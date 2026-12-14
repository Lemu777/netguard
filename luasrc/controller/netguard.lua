module("luci.controller.netguard", package.seeall)

function index()
	if not nixio.fs.access("/etc/config/netguard") then
		return
	end
	entry({"admin", "services", "netguard"}, cbi("netguard/settings"), _("NetGuard 网络守护"), 62)
end
