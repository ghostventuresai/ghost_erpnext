import frappe
from frappe.query_builder.functions import Date
from frappe.utils import flt, get_datetime, getdate, now_datetime, time_diff_in_seconds

from erpnext.manufacturing.doctype.workstation.workstation import (
	get_status_color,
	get_time_logs,
)

JOB_CARD_FIELDS = [
	"name",
	"docstatus",
	"production_item",
	"work_order",
	"operation",
	"total_completed_qty",
	"for_quantity",
	"process_loss_qty",
	"finished_good",
	"transferred_qty",
	"status",
	"expected_start_date",
	"expected_end_date",
	"time_required",
	"wip_warehouse",
	"skip_material_transfer",
	"backflush_from_wip_warehouse",
	"is_paused",
	"manufactured_qty",
	"is_subcontracted",
	"workstation",
]

TODAY_SESSION_FIELDS = [
	"name",
	"docstatus",
	"production_item",
	"finished_good",
	"operation",
	"total_completed_qty",
	"for_quantity",
	"process_loss_qty",
	"total_time_in_mins",
	"status",
	"modified",
]


@frappe.whitelist()
def submit_job_card(job_card: str):
	"""Submit a draft job card whose quantity has already been recorded via End Session."""
	frappe.has_permission("Job Card", "submit", throw=True)
	jc = frappe.get_doc("Job Card", job_card)
	if jc.docstatus == 0:
		jc.submit()
	return {"name": jc.name, "docstatus": jc.docstatus}


def _record_session(job_card, qty, for_quantity, pending_qty, process_loss_qty, end_time):
	"""Record the session qty + close the active time log via Job Card's complete_job_card.

	auto_submit=0 so the backend doesn't auto-create+submit a Manufacture Stock Entry — that's
	a separate manual step driven by the post-submit prompt. Returns the reloaded doc.
	"""
	frappe.has_permission("Job Card", "write", throw=True)

	doc = frappe.get_doc("Job Card", job_card)
	doc.run_method(
		"complete_job_card",
		qty=flt(qty),
		for_quantity=flt(for_quantity),
		pending_qty=flt(pending_qty),
		process_loss_qty=flt(process_loss_qty),
		end_time=end_time,
		auto_submit=0,
	)
	doc.reload()
	return doc


@frappe.whitelist()
def save_and_continue(
	job_card: str,
	qty: float,
	for_quantity: float,
	pending_qty: float,
	process_loss_qty: float,
	end_time: str,
):
	"""Record the session qty + close the time log, then mark the JC as paused
	so the MES keeps it in the active slot for the next session."""
	frappe.has_permission("Job Card", "write", throw=True)
	doc = _record_session(job_card, qty, for_quantity, pending_qty, process_loss_qty, end_time)
	if doc.docstatus == 0:
		doc.db_set("is_paused", 1)
	return {"name": doc.name}


@frappe.whitelist()
def complete_and_submit(
	job_card: str,
	qty: float,
	for_quantity: float,
	pending_qty: float,
	process_loss_qty: float,
	end_time: str,
):
	"""Record the session qty + close the time log + submit the JC."""
	frappe.has_permission("Job Card", "submit", throw=True)
	doc = _record_session(job_card, qty, for_quantity, pending_qty, process_loss_qty, end_time)
	if doc.docstatus == 0:
		doc.submit()
	return {"name": doc.name, "finished_good": doc.finished_good}


@frappe.whitelist()
def make_manufacture_stock_entry(job_card: str):
	"""Build a "Manufacture" Stock Entry for the finished goods and save as draft.

	Mirrors the Job Card form's "Make Stock Entry" button — uses the doc's own
	make_stock_entry_for_semi_fg_item (purpose="Manufacture", job card linked) rather than
	the generic make_stock_entry, which would produce a "Material Transfer for Manufacture".
	Returns the draft SE name so the client can open it in a new tab.
	"""
	frappe.has_permission("Job Card", "read", throw=True)
	frappe.has_permission("Stock Entry", "submit", throw=True)
	doc = frappe.get_doc("Job Card", job_card)
	se = doc.make_stock_entry_for_semi_fg_item(auto_submit=False)
	return {"name": se.get("name")}


@frappe.whitelist()
def get_data(workstation: str | None = None, work_order: str | None = None):
	"""
	Returns job-card data for the Shop Floor page.

	When `work_order` is set it wins over `workstation` and the result spans every
	operation of that Work Order (including subcontracted job cards). When only
	`workstation` is set, the result is the open + in-progress job cards for that
	workstation, excluding subcontracted.
	"""
	if not (workstation or work_order):
		return {"job_cards": [], "capacity": 1, "mode": None}
	if not frappe.has_permission("Job Card", "read"):
		return {"job_cards": [], "capacity": 1, "mode": None}

	filters, mode = _build_job_card_filters(workstation, work_order)
	jc_data = _fetch_job_cards(filters, mode)
	_enrich_job_cards(jc_data)

	capacity, oee = 1, None
	if mode == "workstation":
		capacity = frappe.db.get_value("Workstation", workstation, "production_capacity") or 1
		oee = get_workstation_oee(workstation)

	return {
		"job_cards": jc_data,
		"capacity": capacity,
		"mode": mode,
		"oee": oee,
		"user_employee": frappe.db.get_value("Employee", {"user_id": frappe.session.user}, "name"),
		"today_sessions": get_today_sessions(workstation, work_order),
	}


def _build_job_card_filters(workstation, work_order):
	"""Filters + mode for the job-card query. work_order spans all ops; workstation is operator view."""
	filters = {"docstatus": ("<", 2)}
	if work_order:
		filters["work_order"] = work_order
		return filters, "work_order"

	filters["workstation"] = workstation
	filters["is_subcontracted"] = 0
	filters["status"] = ["!=", "Stopped"]
	return filters, "workstation"


def _fetch_job_cards(filters, mode):
	"""Job cards matching filters. In workstation mode only drafts matter — submitted JCs are
	done from MES's perspective and missed ones are picked up via the standard Job Card list."""
	jc_data = frappe.get_all(
		"Job Card",
		fields=JOB_CARD_FIELDS,
		filters=filters,
		order_by="expected_start_date, expected_end_date",
		limit=50,
	)
	if mode == "workstation":
		jc_data = [row for row in jc_data if row.docstatus == 0]
	return jc_data


def _enrich_job_cards(jc_data):
	"""Decorate every row with display + material-availability data for the page."""
	job_card_names = [row.name for row in jc_data]
	time_logs = get_time_logs(job_card_names) if job_card_names else {}
	allow_excess_transfer = frappe.db.get_single_value("Manufacturing Settings", "job_card_excess_transfer")
	for row in jc_data:
		_enrich_job_card_row(row, time_logs, allow_excess_transfer)


def _enrich_job_card_row(row, time_logs, allow_excess_transfer):
	"""Attach status label, item image/uom, time logs and material availability to one row."""
	if row.status == "Open":
		row.status = "Not Started"

	item_code = row.finished_good or row.production_item
	row.fg_uom = frappe.get_cached_value("Item", item_code, "stock_uom") if item_code else None
	row.item_image = frappe.get_cached_value("Item", item_code, "image") if item_code else None
	row.status_colour = get_status_color(row.status)
	row.time_logs = time_logs.get(row.name, [])
	row.make_material_request = bool(row.for_quantity > row.transferred_qty or allow_excess_transfer)
	# Required vs transferred + on-hand in source — operator sees shortages before starting work.
	row.materials = get_job_card_materials(row.name)


def get_job_card_materials(job_card: str) -> list[dict]:
	"""Required vs transferred + on-hand stock for each raw material in the source warehouse.

	Powers the active-job Materials side panel — operator sees shortages before starting work.
	"""
	items = frappe.get_all(
		"Job Card Item",
		filters={"parent": job_card},
		fields=["item_code", "item_name", "source_warehouse", "required_qty", "transferred_qty", "uom"],
		order_by="idx",
	)
	if not items:
		return []

	on_hand_map = _get_on_hand_map(items)
	return [_build_material_row(it, on_hand_map) for it in items]


def _get_on_hand_map(items) -> dict[tuple[str, str], float]:
	"""Map (item_code, warehouse) → on-hand qty via batched Bin lookups."""
	pairs = {(it.item_code, it.source_warehouse) for it in items if it.source_warehouse}
	if not pairs:
		return {}

	bin_rows = frappe.get_all(
		"Bin",
		filters={
			"item_code": ["in", list({p[0] for p in pairs})],
			"warehouse": ["in", list({p[1] for p in pairs})],
		},
		fields=["item_code", "warehouse", "actual_qty"],
	)
	return {(b.item_code, b.warehouse): flt(b.actual_qty) for b in bin_rows}


def _build_material_row(it, on_hand_map) -> dict:
	"""One material entry with shortage + status pill for the side panel."""
	required = flt(it.required_qty)
	transferred = flt(it.transferred_qty)
	on_hand = on_hand_map.get((it.item_code, it.source_warehouse), 0.0)
	shortage = max(required - transferred, 0.0)
	if transferred >= required:
		status = "ready"
	elif on_hand >= shortage:
		status = "available"
	else:
		status = "short"
	return {
		"item_code": it.item_code,
		"item_name": it.item_name or it.item_code,
		"source_warehouse": it.source_warehouse,
		"required_qty": required,
		"transferred_qty": transferred,
		"on_hand_qty": on_hand,
		"shortage": shortage,
		"uom": it.uom or "",
		"status": status,
	}


def get_today_sessions(workstation: str | None, work_order: str | None) -> list[dict]:
	"""Submitted job cards finalized today — used for the bottom 'Today's Sessions' strip.

	Filtered on docstatus=1 only (draft/cancelled excluded). The status pill follows the
	job card's own status (e.g. Work In Progress → orange, Completed → green).
	"""
	filters = _today_sessions_filters(workstation, work_order)
	if filters is None:
		return []

	rows = frappe.get_all(
		"Job Card",
		filters=filters,
		fields=TODAY_SESSION_FIELDS,
		order_by="modified desc",
		limit=10,
	)
	for r in rows:
		item_code = r.finished_good or r.production_item
		r.item_image = frappe.get_cached_value("Item", item_code, "image") if item_code else None
		r.status_colour = get_status_color(r.status)
	return rows


def _today_sessions_filters(workstation, work_order) -> dict | None:
	"""Submitted-today filter scoped to a work order or workstation; None if neither given."""
	filters = {"docstatus": 1, "modified": [">=", get_datetime(f"{getdate()} 00:00:00")]}
	if work_order:
		filters["work_order"] = work_order
	elif workstation:
		filters["workstation"] = workstation
	else:
		return None
	return filters


def get_workstation_oee(workstation: str) -> dict | None:
	"""
	OEE = Availability X Performance X Quality, computed for today only.

	Caveat: without a downtime-reason capture step, Availability is just
	(actual_run_time / scheduled_time) — it cannot distinguish planned breaks
	from unplanned breakdowns. The number is directional, not audit-grade.
	"""
	today = getdate()
	scheduled_min = flt(frappe.db.get_value("Workstation", workstation, "total_working_hours")) * 60
	actual_run_min, ideal_min = _get_run_and_ideal_minutes(workstation, today)
	completed_jcs = _get_completed_jcs_today(workstation, today)

	# No activity at all today — nothing to display.
	if actual_run_min == 0 and not completed_jcs:
		return None
	return _build_oee(scheduled_min, actual_run_min, ideal_min, completed_jcs)


def _get_run_and_ideal_minutes(workstation, today) -> tuple[float, float]:
	"""Sum actual run minutes (clipped to today) and the ideal minutes for produced qty."""
	today_start = get_datetime(f"{today} 00:00:00")
	today_end = get_datetime(f"{today} 23:59:59")
	now = now_datetime()
	actual_run_min = 0.0
	ideal_min = 0.0
	for log in _get_oee_time_logs(workstation, today_start, today_end):
		# Clip the log's interval to today's window for fair attribution.
		start = max(get_datetime(log.from_time), today_start)
		end = min(get_datetime(log.to_time) if log.to_time else now, today_end)
		if end > start:
			actual_run_min += time_diff_in_seconds(end, start) / 60
		if log.completed_qty and log.for_quantity and log.time_required:
			ideal_min += (flt(log.time_required) / flt(log.for_quantity)) * flt(log.completed_qty)
	return actual_run_min, ideal_min


def _get_oee_time_logs(workstation, today_start, today_end) -> list[dict]:
	"""Job Card time logs whose interval overlaps today's window."""
	tl = frappe.qb.DocType("Job Card Time Log")
	jc = frappe.qb.DocType("Job Card")
	return (
		frappe.qb.from_(tl)
		.inner_join(jc)
		.on(jc.name == tl.parent)
		.select(tl.from_time, tl.to_time, tl.completed_qty, jc.for_quantity, jc.time_required)
		.where(jc.workstation == workstation)
		.where(jc.docstatus < 2)
		.where(tl.from_time <= today_end)
		.where(tl.to_time.isnull() | (tl.to_time >= today_start))
	).run(as_dict=True)


def _get_completed_jcs_today(workstation, today) -> list[dict]:
	"""Job cards completed/submitted today — process loss is finalized at submission."""
	jc = frappe.qb.DocType("Job Card")
	return (
		frappe.qb.from_(jc)
		.select(jc.total_completed_qty, jc.process_loss_qty)
		.where(jc.workstation == workstation)
		.where(jc.status.isin(["Completed", "Submitted"]))
		.where(Date(jc.modified) == today)
	).run(as_dict=True)


def _build_oee(scheduled_min, actual_run_min, ideal_min, completed_jcs) -> dict:
	"""Combine the three OEE factors into the response payload."""
	total_completed = sum(flt(j.total_completed_qty) for j in completed_jcs)
	total_loss = sum(flt(j.process_loss_qty) for j in completed_jcs)
	availability = min(actual_run_min / scheduled_min, 1.0) if scheduled_min > 0 else None
	performance = min(ideal_min / actual_run_min, 1.0) if actual_run_min > 0 else 0.0
	quality = (total_completed - total_loss) / total_completed if total_completed > 0 else 1.0
	# OEE requires all three factors; without a schedule, Availability is unknown.
	oee_val = round(availability * performance * quality * 100, 1) if availability is not None else None
	return {
		"oee": oee_val,
		"availability": round(availability * 100, 1) if availability is not None else None,
		"performance": round(performance * 100, 1),
		"quality": round(quality * 100, 1),
	}
