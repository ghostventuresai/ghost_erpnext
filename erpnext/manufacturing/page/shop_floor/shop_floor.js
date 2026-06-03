frappe.pages["shop-floor"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: __("Shop Floor"),
		single_column: true,
	});

	frappe.shop_floor = new frappe.ui.ShopFloor(
		{ wrapper: $(wrapper).find(".layout-main-section") },
		wrapper.page
	);
};

// Pick up filters passed in via frappe.route_options (e.g. the "Shop Floor" button on Work Order).
// on_page_show fires on every navigation, so it also works when the page is already cached.
frappe.pages["shop-floor"].on_page_show = function () {
	if (frappe.shop_floor && frappe.shop_floor.apply_route_options) {
		frappe.shop_floor.apply_route_options();
	}
};
