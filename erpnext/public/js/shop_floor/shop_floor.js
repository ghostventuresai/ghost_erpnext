class ShopFloor {
	constructor({ wrapper }, page) {
		this.wrapper = $(wrapper);
		this.page = page;
		this.timer_intervals = {};
		this.capacity = 1;
		this.mode = null;
		// Remembers each Materials panel's open/closed state (keyed by job card) so it
		// survives re-renders — otherwise a reload right after a click resets the panel.
		this.materials_open = {};

		this.make();
		this.add_filters();
		this.prepare_menu();
		this.bind_realtime();
	}

	make() {
		this.wrapper.append(`
			<div class="mes-page" style="padding: 16px 24px 32px;">
				<div class="mes-filters row" style="margin: 0; padding: 8px 0 16px;"></div>
				<div class="mes-content">
					<div class="text-center text-muted" style="padding: 60px 20px;">
						<div style="font-size: 1.2em; margin-bottom: 8px;">${__("Select a machine or work order to begin")}</div>
					</div>
				</div>
			</div>
		`);
		this.filter_wrapper = this.wrapper.find(".mes-filters");
		this.content_wrapper = this.wrapper.find(".mes-content");
	}

	add_filters() {
		this.workstation_filter = frappe.ui.form.make_control({
			df: {
				fieldtype: "Link",
				options: "Workstation",
				fieldname: "workstation",
				label: __("Machine"),
				onchange: () => this.load(),
			},
			parent: this.filter_wrapper,
			render_input: true,
		});
		this.workstation_filter.$wrapper.addClass("form-column col-sm-3");

		this.work_order_filter = frappe.ui.form.make_control({
			df: {
				fieldtype: "Link",
				options: "Work Order",
				fieldname: "work_order",
				label: __("Work Order"),
				onchange: () => this.load(),
			},
			parent: this.filter_wrapper,
			render_input: true,
		});
		this.work_order_filter.$wrapper.addClass("form-column col-sm-3");
	}

	apply_route_options() {
		// Filters handed off from another page (e.g. Work Order's "Shop Floor" button).
		const opts = frappe.route_options;
		if (!opts || (!opts.work_order && !opts.workstation)) {
			return;
		}
		frappe.route_options = null;

		// Programmatic set_value doesn't fire the input's onchange, so trigger load() ourselves.
		Promise.all([
			this.work_order_filter.set_value(opts.work_order || ""),
			this.workstation_filter.set_value(opts.workstation || ""),
		]).then(() => this.load());
	}

	load() {
		const workstation = this.workstation_filter.get_value();
		const work_order = this.work_order_filter.get_value();

		if (!workstation && !work_order) {
			this.clear_timers();
			this.content_wrapper.html(`
				<div class="text-center text-muted" style="padding: 60px 20px;">
					<div style="font-size: 1.2em; margin-bottom: 8px;">${__("Select a machine or work order to begin")}</div>
				</div>
			`);
			return;
		}

		this.workstation = workstation;
		this.work_order = work_order;

		frappe.call({
			method: "erpnext.manufacturing.page.shop_floor.shop_floor.get_data",
			args: {
				workstation: work_order ? null : workstation,
				work_order: work_order || null,
			},
			callback: (r) => {
				const data = r.message || {};
				this.job_cards = data.job_cards || [];
				this.capacity = cint(data.capacity) || 1;
				this.mode = data.mode || (work_order ? "work_order" : "workstation");
				this.oee = data.oee || null;
				this.user_employee = data.user_employee || null;
				this.today_sessions = data.today_sessions || [];
				this.compute_state();
				this.render();
			},
		});
	}

	compute_state() {
		this.active_jobs = [];
		this.queue = [];
		this.pending_submission = [];
		this.completed = [];

		for (const jc of this.job_cards) {
			// Same materials-ready rule as job_card.js make_dashboard.
			jc._materials_ready = !!(
				jc.skip_material_transfer ||
				flt(jc.transferred_qty) >= flt(jc.for_quantity) + flt(jc.process_loss_qty) ||
				!jc.finished_good
			);

			// Submitted JCs are historical from the Shop Floor's POV — only appear here in work_order mode.
			if (jc.docstatus === 1) {
				this.completed.push(jc);
				continue;
			}

			const last_log =
				jc.time_logs && jc.time_logs.length ? jc.time_logs[jc.time_logs.length - 1] : null;
			const is_running = last_log && !last_log.to_time && !jc.is_paused;
			const is_paused = jc.is_paused;

			if (is_running || is_paused) {
				this.active_jobs.push(jc);
			} else if (jc.status === "Completed") {
				// All qty accounted for but still draft — waiting on Submit.
				this.pending_submission.push(jc);
			} else {
				this.queue.push(jc);
			}
		}

		// Slot rules — all active jobs are always shown; the grid (col-md-6) wraps them 2 per row.
		//   workstation mode: capacity-many slots, expanded to fit every active job (+ empty placeholders for spare capacity).
		//   work_order mode:  one slot per active job (no empty placeholders).
		let slot_count;
		if (this.mode === "work_order") {
			slot_count = this.active_jobs.length;
		} else {
			slot_count = Math.max(this.capacity, this.active_jobs.length, 1);
		}

		this.slots = [];
		for (let i = 0; i < slot_count; i++) {
			this.slots.push(this.active_jobs[i] || null);
		}

		// Auto-pick: when nothing is running, surface the next queue item in the slot
		// (preserves operator flow — no popup, just a "ready to start" card up top).
		if (this.active_jobs.length === 0 && this.queue.length > 0) {
			const next_up = this.queue.shift();
			next_up._is_next_up = true;
			this.slots[0] = next_up;
		}

		this.summary = {
			active_count: this.active_jobs.length,
			queue_count: this.queue.length,
			completed_count: this.completed.length + this.pending_submission.length,
			capacity: this.capacity,
		};
	}

	render() {
		this.clear_timers();
		this.content_wrapper.empty();

		const html = frappe.render_template("shop_floor_template", {
			workstation: this.workstation,
			work_order: this.work_order,
			mode: this.mode,
			slots: this.slots,
			active_jobs: this.active_jobs,
			queue: this.queue,
			pending_submission: this.pending_submission,
			completed: this.completed,
			today_sessions: this.today_sessions || [],
			summary: this.summary,
			oee: this.oee,
		});
		this.content_wrapper.html(html);

		// Restore each Materials panel to its remembered open/closed state (or seed the
		// memory from the template's default). Keeps the panel stable across re-renders.
		this.content_wrapper.find(".mes-materials-inline").each((i, el) => {
			const $el = $(el);
			const name = $el.attr("data-job-card");
			if (!name) return;
			if (name in this.materials_open) {
				$el.toggleClass("is-open", this.materials_open[name]);
			} else {
				this.materials_open[name] = $el.hasClass("is-open");
			}
		});

		this.bind_events();

		for (const jc of this.active_jobs) {
			if (jc.is_paused) {
				this.render_timer(jc.name, this.elapsed_seconds(jc));
			} else {
				this.start_timer_for(jc);
			}
		}
	}

	clear_timers() {
		for (const id of Object.values(this.timer_intervals)) {
			clearInterval(id);
		}
		this.timer_intervals = {};
	}

	bind_events() {
		const me = this;

		// Collapsible Materials panel — class-driven toggle (single click, icon stays in sync).
		// The Transfer Materials button inside stops propagation, so it won't toggle the panel.
		this.wrapper.find(".mes-materials-summary").on("click", function (e) {
			if ($(e.target).closest(".mes-btn-transfer").length) return;
			const $inline = $(this).closest(".mes-materials-inline");
			const open = !$inline.hasClass("is-open");
			$inline.toggleClass("is-open", open);
			const name = $inline.attr("data-job-card");
			if (name) me.materials_open[name] = open;
		});

		this.wrapper.find(".mes-btn-start").on("click", function () {
			const jc_name = $(this).attr("data-job-card");
			me.start_job(jc_name);
		});
		this.wrapper.find(".mes-btn-pause").on("click", function () {
			const jc_name = $(this).attr("data-job-card");
			me.pause_job(jc_name);
		});
		this.wrapper.find(".mes-btn-resume").on("click", function () {
			const jc_name = $(this).attr("data-job-card");
			me.resume_job(jc_name);
		});
		this.wrapper.find(".mes-btn-end-session").on("click", function () {
			const jc_name = $(this).attr("data-job-card");
			me.end_session(jc_name);
		});
		this.wrapper.find(".mes-btn-submit").on("click", function () {
			const jc_name = $(this).attr("data-job-card");
			me.submit_job_card(jc_name);
		});
		this.wrapper.find(".mes-btn-transfer").on("click", function (e) {
			e.preventDefault();
			const jc_name = $(this).attr("data-job-card");
			me.transfer_materials(jc_name);
		});
	}

	start_job(job_card) {
		const me = this;

		// Capacity enforcement only meaningful in workstation mode (capacity is per-workstation).
		if (this.mode === "workstation" && this.active_jobs.length >= this.capacity) {
			frappe.msgprint({
				title: __("Capacity Reached"),
				message: __(
					"This machine can run at most {0} job(s) in parallel. Pause or complete a running job before starting another.",
					[this.capacity]
				),
				indicator: "orange",
			});
			return;
		}

		const default_employee = this.user_employee;

		const dialog = new frappe.ui.Dialog({
			title: __("Start Job"),
			fields: [
				{
					label: __("Start Time"),
					fieldname: "start_time",
					fieldtype: "Datetime",
					default: frappe.datetime.now_datetime(),
				},
				{ fieldtype: "Section Break" },
				{
					label: __("Employees"),
					fieldname: "employees",
					fieldtype: "Table",
					data: default_employee ? [{ employee: default_employee }] : [],
					fields: [
						{
							label: __("Employee"),
							fieldname: "employee",
							fieldtype: "Link",
							options: "Employee",
							in_list_view: 1,
						},
					],
				},
			],
			primary_action_label: __("Start"),
			primary_action: (values) => {
				dialog.hide();
				me.update_job_card(job_card, "start_timer", {
					start_time: values.start_time,
					employees: values.employees || [],
				});
			},
		});
		dialog.show();
	}

	pause_job(jc_name) {
		this.update_job_card(jc_name, "pause_job", {
			end_time: frappe.datetime.now_datetime(),
		});
	}

	resume_job(jc_name) {
		this.update_job_card(jc_name, "resume_job", {
			start_time: frappe.datetime.now_datetime(),
		});
	}

	end_session(jc_name) {
		const me = this;
		const jc = this.active_jobs.find((j) => j.name === jc_name);
		if (!jc) return;

		// Match job_card.js: prefer doc.pending_qty if it was set on a previous cycle,
		// otherwise default to the remaining quantity.
		let pending = flt(jc.for_quantity) - flt(jc.total_completed_qty);
		if (flt(jc.pending_qty) > 0) {
			pending = flt(jc.pending_qty);
		}

		const fields = [
			{
				fieldtype: "Float",
				label: __("Qty to Manufacture"),
				fieldname: "for_quantity",
				reqd: 1,
				default: pending,
				change() {
					const d = me.session_dialog;
					d.set_value("completed_qty", d.get_value("for_quantity"));
					d.set_value("process_loss_qty", 0);
				},
			},
			{
				fieldtype: "Float",
				label: __("Completed Quantity"),
				fieldname: "completed_qty",
				reqd: 1,
				default: pending,
				change() {
					const d = me.session_dialog;
					const remaining = flt(d.get_value("for_quantity")) - flt(d.get_value("completed_qty"));
					if (remaining > 0 && remaining !== flt(d.get_value("pending_qty"))) {
						d.set_value("pending_qty", remaining);
					}
				},
			},
			{
				fieldtype: "Float",
				label: __("Pending Quantity"),
				fieldname: "pending_qty",
				default: 0.0,
				change() {
					const d = me.session_dialog;
					const pl =
						flt(d.get_value("for_quantity")) -
						flt(d.get_value("completed_qty")) -
						flt(d.get_value("pending_qty"));
					if (pl >= 0 && pl !== flt(d.get_value("process_loss_qty"))) {
						d.set_value("process_loss_qty", pl);
					}
				},
			},
			{
				fieldtype: "Float",
				label: __("Process Loss Quantity"),
				fieldname: "process_loss_qty",
				default: 0.0,
				change() {
					const d = me.session_dialog;
					const remaining =
						flt(d.get_value("for_quantity")) -
						flt(d.get_value("completed_qty")) -
						flt(d.get_value("process_loss_qty"));
					if (remaining >= 0 && remaining !== flt(d.get_value("pending_qty"))) {
						d.set_value("pending_qty", remaining);
					}
				},
			},
			{ fieldtype: "Section Break" },
			{
				fieldtype: "Datetime",
				label: __("End Time"),
				fieldname: "end_time",
				default: frappe.datetime.now_datetime(),
			},
		];

		const get_payload = () => {
			const data = me.session_dialog.get_values();
			if (!data) return null;
			if (flt(data.completed_qty) <= 0) {
				frappe.throw(__("Completed Quantity should be greater than 0"));
			}
			return {
				job_card: jc.name,
				qty: flt(data.completed_qty),
				for_quantity: flt(data.for_quantity),
				pending_qty: flt(data.pending_qty),
				process_loss_qty: flt(data.process_loss_qty),
				end_time: data.end_time,
			};
		};

		const save_and_continue = () => {
			const args = get_payload();
			if (!args) return;
			me.session_dialog.hide();
			frappe.call({
				method: "erpnext.manufacturing.page.shop_floor.shop_floor.save_and_continue",
				args: args,
				freeze: true,
				freeze_message: __("Saving job card..."),
				callback: () => me.load(),
			});
		};

		const submit_session = () => {
			const args = get_payload();
			if (!args) return;
			me.session_dialog.hide();
			frappe.call({
				method: "erpnext.manufacturing.page.shop_floor.shop_floor.complete_and_submit",
				args: args,
				freeze: true,
				freeze_message: __("Submitting job card..."),
				callback: (r) => {
					me.load();
					if (r.message && r.message.finished_good) {
						me.prompt_manufacture_entry(jc.name);
					}
				},
			});
		};

		// secondary_action sits in .standard-actions next to primary (add_custom_action would
		// drop it into the far-left .custom-actions block and break the visual grouping).
		me.session_dialog = new frappe.ui.Dialog({
			title: __("End Session"),
			fields: fields,
			primary_action_label: __("Submit"),
			primary_action: submit_session,
			secondary_action_label: __("Save & Continue"),
			secondary_action: save_and_continue,
		});
		me.session_dialog.show();
	}

	prompt_manufacture_entry(jc_name) {
		const me = this;
		const dialog = new frappe.ui.Dialog({
			title: __("Job Card Submitted"),
			fields: [
				{
					fieldtype: "HTML",
					options: `
						<div style="text-align: center; padding: 12px 0 4px;">
							<div style="font-size: 1.05em; margin-bottom: 6px;">
								${__("Job card {0} has been submitted.", [frappe.utils.escape_html(jc_name)])}
							</div>
							<div style="color: var(--text-muted);">
								${__("Create a Manufacture stock entry for the finished goods?")}
							</div>
						</div>
					`,
				},
			],
			primary_action_label: __("Make Manufacture Entry"),
			primary_action: () => {
				dialog.hide();
				me.make_manufacture_entry(jc_name);
			},
			secondary_action_label: __("Skip"),
			secondary_action: () => dialog.hide(),
		});
		dialog.show();
	}

	submit_job_card(jc_name) {
		const me = this;
		frappe.confirm(__("Submit job card {0}? This finalizes the job card.", [jc_name]), () => {
			frappe.call({
				method: "erpnext.manufacturing.page.shop_floor.shop_floor.submit_job_card",
				args: { job_card: jc_name },
				freeze: true,
				freeze_message: __("Submitting job card..."),
				callback: () => me.load(),
			});
		});
	}

	make_manufacture_entry(jc_name) {
		// Server-side helper inserts a draft Manufacture SE and returns its name,
		// so we can open it in a new tab (an unsaved sync'd doc wouldn't survive the hop).
		frappe.call({
			method: "erpnext.manufacturing.page.shop_floor.shop_floor.make_manufacture_stock_entry",
			args: { job_card: jc_name },
			freeze: true,
			freeze_message: __("Preparing stock entry..."),
			callback: (r) => {
				if (r.message && r.message.name) {
					window.open(`/app/stock-entry/${encodeURIComponent(r.message.name)}`, "_blank");
				}
			},
		});
	}

	transfer_materials(jc_name) {
		if (!jc_name) return;
		frappe.call({
			method: "erpnext.manufacturing.doctype.job_card.job_card.make_stock_entry",
			args: { source_name: jc_name },
			callback: (r) => {
				const doc = frappe.model.sync(r.message);
				frappe.set_route("Form", doc[0].doctype, doc[0].name);
			},
		});
	}

	update_job_card(job_card, method, data, on_success) {
		const me = this;
		frappe.call({
			method: "erpnext.manufacturing.doctype.workstation.workstation.update_job_card",
			args: {
				job_card: job_card,
				method: method,
				start_time: data.start_time || "",
				employees: data.employees || [],
				end_time: data.end_time || "",
				qty: data.qty || 0,
				for_quantity: data.for_quantity || 0,
				pending_qty: data.pending_qty || 0,
				process_loss_qty: data.process_loss_qty || 0,
				auto_submit: data.auto_submit || 0,
			},
			freeze: true,
			freeze_message: __("Updating job card..."),
			callback: () => {
				me.load();
				if (on_success) on_success();
			},
		});
	}

	start_timer_for(jc) {
		let elapsed = this.elapsed_seconds(jc);
		this.render_timer(jc.name, elapsed);

		this.timer_intervals[jc.name] = setInterval(() => {
			elapsed += 1;
			this.render_timer(jc.name, elapsed);
		}, 1000);
	}

	elapsed_seconds(jc) {
		let total = 0;
		for (const log of jc.time_logs || []) {
			if (log.to_time) {
				if (log.time_in_mins) {
					total += flt(log.time_in_mins, 2) * 60;
				} else {
					total += moment(log.to_time).diff(log.from_time, "seconds");
				}
			} else {
				total += moment().diff(log.from_time, "seconds");
			}
		}
		return total;
	}

	render_timer(jc_name, seconds) {
		const h = Math.floor(seconds / 3600);
		const m = Math.floor((seconds - h * 3600) / 60);
		const s = cint(seconds - h * 3600 - m * 60);
		const pad = (n) => (n < 10 ? "0" + n : String(n));

		const timer = this.wrapper.find(`.mes-job-timer[data-job-card="${jc_name}"]`);
		timer.find(".h").text(pad(h));
		timer.find(".m").text(pad(m));
		timer.find(".s").text(pad(s));
	}

	bind_realtime() {
		frappe.realtime.on("update_workstation_status", (data) => {
			if (data && data.name === this.workstation) {
				this.load();
			}
		});
	}

	prepare_menu() {
		this.page.add_menu_item(__("Refresh"), () => this.load());
		this.page.set_secondary_action(__("Scan Job Card"), () => this.open_scanner(), "scan");
	}

	open_scanner() {
		const me = this;
		const dialog = new frappe.ui.Dialog({
			title: __("Scan Job Card"),
			fields: [
				{
					label: __("Scan or enter Job Card"),
					fieldname: "job_card",
					fieldtype: "Data",
					options: "Barcode",
				},
			],
			primary_action_label: __("Continue"),
			primary_action: (values) => {
				if (!values.job_card) return;
				dialog.hide();
				me.handle_scanned_job_card(values.job_card);
			},
		});
		dialog.show();
	}

	handle_scanned_job_card(job_card) {
		const me = this;
		// Prefer the already-loaded card so we can act on its live state (running / paused / etc.).
		const jc = (this.job_cards || []).find((j) => j.name === job_card);
		if (jc) {
			me.route_scanned_action(jc);
			return;
		}

		// Not in the current view — fetch just enough to pick the right action.
		frappe.db.get_value("Job Card", job_card, ["status", "is_paused", "docstatus"]).then((r) => {
			const data = r && r.message;
			if (!data || !data.status) {
				frappe.msgprint(__("Job Card {0} was not found.", [job_card]));
				return;
			}
			if (cint(data.docstatus) === 1) {
				frappe.msgprint(__("Job Card {0} is already submitted.", [job_card]));
			} else if (cint(data.is_paused)) {
				me.resume_job(job_card);
			} else if (data.status === "Work In Progress") {
				frappe.msgprint(
					__(
						"Job Card {0} is already running. Open its machine or work order to pause or complete it.",
						[job_card]
					)
				);
			} else if (data.status === "Completed") {
				me.submit_job_card(job_card);
			} else {
				me.start_job(job_card);
			}
		});
	}

	route_scanned_action(jc) {
		const me = this;
		if (jc.docstatus === 1) {
			frappe.msgprint(__("Job Card {0} is already submitted.", [jc.name]));
			return;
		}
		if (jc.status === "Completed") {
			// Qty already recorded — it just needs submitting.
			me.submit_job_card(jc.name);
			return;
		}
		if (jc.is_paused) {
			me.resume_job(jc.name);
			return;
		}

		const last_log = jc.time_logs && jc.time_logs.length ? jc.time_logs[jc.time_logs.length - 1] : null;
		const is_running = !!(last_log && !last_log.to_time);
		if (is_running) {
			// Already on the clock — offer the same actions as the active card (Pause / Complete).
			me.prompt_running_action(jc);
		} else {
			me.start_job(jc.name);
		}
	}

	prompt_running_action(jc) {
		const me = this;
		const dialog = new frappe.ui.Dialog({
			title: __("Job {0} is running", [jc.name]),
			fields: [
				{
					fieldtype: "HTML",
					options: `
						<div style="padding: 8px 0; color: var(--text-muted);">
							${__("{0} is already in progress. Pause it or complete the session.", [
								frappe.utils.escape_html(jc.finished_good || jc.production_item || jc.name),
							])}
						</div>
					`,
				},
			],
			primary_action_label: __("Complete"),
			primary_action: () => {
				dialog.hide();
				me.end_session(jc.name);
			},
			secondary_action_label: __("Pause"),
			secondary_action: () => {
				dialog.hide();
				me.pause_job(jc.name);
			},
		});
		dialog.show();
	}
}

frappe.ui.ShopFloor = ShopFloor;
