local m, s, o
local sys = require "luci.sys"

m = Map("netguard", translate("NetGuard 网络守护"),
	translate("SSR 自动接入 + DNS 去广告 + 隐私獾（DNS 级学习式拦截）。修改后自动重载。"))

-- 总开关
s = m:section(NamedSection, "global", "global", translate("基本设置"))
s.addremove = false

o = s:option(Flag, "enabled", translate("启用"))
o.rmempty = false

o = s:option(Flag, "proxy", translate("启用 SSR 透明代理"))
o.default = "1"

o = s:option(ListValue, "route_mode", translate("分流模式"))
o:value("chnroute", translate("国内直连，其余走代理（需 chnroute 列表）"))
o:value("global", translate("全局代理"))
o.default = "chnroute"

o = s:option(Value, "redir_port", translate("透明代理端口"))
o.datatype = "port"
o.default = "1234"

o = s:option(Value, "socks_port", translate("本地 SOCKS5 端口"))
o.datatype = "port"
o.default = "1080"

o = s:option(Value, "proxy_dns", translate("代理侧 DNS"))
o.default = "1.1.1.1:53"
o.description = translate("gfw 域名通过 SSR 隧道向此 DNS 查询")

o = s:option(Value, "lan_ifaces", translate("LAN 接口"))
o.placeholder = "br-lan"
o.description = translate("留空自动从 network.lan 读取，多个用空格分隔")

o = s:option(Flag, "udp_relay", translate("转发 UDP（QUIC/游戏可能受影响）"))
o.default = "0"

-- SSR 节点
s = m:section(TypedSection, "node", translate("SSR 节点"))
s.anonymous = true
s.addremove = true
s.template = "cbi/tblsection"

o = s:option(Flag, "enabled", translate("启用"))
o.default = "1"
o.rmempty = false

o = s:option(Value, "alias", translate("备注"))
o = s:option(Value, "server", translate("服务器"))
o.datatype = "host"
o = s:option(Value, "server_port", translate("端口"))
o.datatype = "port"
o = s:option(Value, "password", translate("密码"))
o.password = true
o = s:option(ListValue, "method", translate("加密方式"))
for _, v in ipairs({"aes-256-cfb","aes-128-cfb","chacha20","chacha20-ietf","rc4-md5","aes-256-gcm","chacha20-ietf-poly1305"}) do
	o:value(v, v)
end
o.default = "aes-256-cfb"
o = s:option(ListValue, "protocol", translate("协议插件"))
for _, v in ipairs({"origin","auth_sha1_v4","auth_aes128_md5","auth_aes128_sha1","auth_chain_a","auth_chain_b"}) do
	o:value(v, v)
end
o.default = "origin"
o = s:option(Value, "protocol_param", translate("协议参数"))
o = s:option(ListValue, "obfs", translate("混淆插件"))
for _, v in ipairs({"plain","http_simple","http_post","tls1.2_ticket_auth","tls1.2_ticket_fastauth"}) do
	o:value(v, v)
end
o.default = "plain"
o = s:option(Value, "obfs_param", translate("混淆参数"))

-- 去广告
s = m:section(NamedSection, "global", "global", translate("DNS 去广告"))
s.addremove = false
o = s:option(Flag, "adblock", translate("启用"))
o.default = "1"
o = s:option(Value, "max_block", translate("最大拦截条目"))
o.datatype = "uinteger"
o.default = "200000"
o = s:option(Button, "_ads", translate("更新在线广告规则"))
o.inputtitle = translate("立即更新")
o.write = function()
	sys.call("(/usr/sbin/netguard update ads; /usr/sbin/netguard reload) >/dev/null 2>&1 &")
end

-- 隐私獾
s = m:section(NamedSection, "global", "global", translate("隐私獾（DNS 级学习）"))
s.addremove = false
o = s:option(Flag, "badger", translate("启用"))
o.default = "1"
o = s:option(Flag, "badger_learn", translate("启用学习（会打开 dnsmasq 查询日志）"))
o.default = "1"
o = s:option(Flag, "badger_autoblock", translate("达到阈值后自动拦截"))
o.default = "1"
o = s:option(Value, "badger_threshold", translate("阈值：出现在多少个不同站点后拦截"))
o.datatype = "uinteger"
o.default = "3"
o = s:option(Value, "badger_expire", translate("过期天数"))
o.datatype = "uinteger"
o.default = "30"

-- 状态
s = m:section(TypedSection, "global", translate("运行状态"))
s.anonymous = true
o = s:option(DummyValue, "_st")
o.rawhtml = true
o.cfgvalue = function()
	local out = sys.exec("/usr/sbin/netguard status 2>&1")
	return "<pre style='white-space:pre-wrap'>" .. (out or "") .. "</pre>"
end
o = s:option(Button, "_reload", translate("重载配置"))
o.inputtitle = translate("立即重载")
o.write = function()
	sys.call("/usr/sbin/netguard reload >/dev/null 2>&1")
end

return m
