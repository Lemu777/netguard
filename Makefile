# SPDX-License-Identifier: MIT
include $(TOPDIR)/rules.mk

PKG_NAME:=netguard
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_LICENSE:=MIT

PKG_MAINTAINER:=Lemu777
PKG_BUILD_DIR:=$(BUILD_DIR)/$(PKG_NAME)

include $(INCLUDE_DIR)/package.mk

define Package/netguard
  SECTION:=net
  CATEGORY:=Network
  SUBMENU:=Web Servers/Proxies
  TITLE:=Dual-backend proxy + DNS adblock + privacy badger + accel
  PKGARCH:=all
  DEPENDS:=+dnsmasq +curl
endef

define Package/netguard/description
  netguard 把五件事装进一个 procd 守护进程（代理后端 SSR/Clash 二选一）：
  1) SSR 或 Clash(mihomo) 双后端透明代理（chnroute 分流 / 全局，fw4 优先 fw3 兜底）；
  2) 基于本地规则的 DNS 去广告（hosts / AdBlock / 裸域名三种格式）；
  3) DNS 级「隐私獾」：学习跨站第三方域名，超过阈值自动拦截；
  4) 节点自动选优（定时测速打分、超容差才切换）；
  5) 加速层（BBR/TFO/conntrack/MTU/SQM）与隐私强化（DNS 劫持/DoT 封堵/IPv6 旁路）。
  运行期按后端需要 ssr-libev 或 mihomo 二进制，nftables 与 iptables+ipset 任一即可。
endef

define Package/netguard/conffiles
/etc/config/netguard
/etc/netguard/rules/ads.txt
/etc/netguard/rules/trackers.txt
/etc/netguard/rules/custom.txt
/etc/netguard/rules/allow.txt
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Compile
endef

define Package/netguard/install
	$(INSTALL_DIR) $(1)/etc/init.d $(1)/etc/config $(1)/etc/netguard/rules
	$(INSTALL_DIR) $(1)/usr/sbin $(1)/usr/lib/netguard $(1)/root/etc/uci-defaults
	$(INSTALL_BIN) ./files/etc/init.d/netguard $(1)/etc/init.d/netguard
	$(INSTALL_CONF) ./files/etc/config/netguard $(1)/etc/config/netguard
	$(INSTALL_CONF) ./files/etc/netguard/rules/ads.txt $(1)/etc/netguard/rules/ads.txt
	$(INSTALL_CONF) ./files/etc/netguard/rules/trackers.txt $(1)/etc/netguard/rules/trackers.txt
	$(INSTALL_CONF) ./files/etc/netguard/rules/custom.txt $(1)/etc/netguard/rules/custom.txt
	$(INSTALL_CONF) ./files/etc/netguard/rules/allow.txt $(1)/etc/netguard/rules/allow.txt
	$(INSTALL_BIN) ./files/usr/sbin/netguard $(1)/usr/sbin/netguard
	$(INSTALL_DATA) ./files/usr/lib/netguard/*.sh $(1)/usr/lib/netguard/
	$(INSTALL_DATA) ./files/usr/lib/netguard/*.awk $(1)/usr/lib/netguard/
	$(INSTALL_BIN) ./files/root/etc/uci-defaults/90-netguard $(1)/root/etc/uci-defaults/90-netguard
endef

define Package/luci-app-netguard
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=3. Applications
  TITLE:=LuCI for netguard
  PKGARCH:=all
  DEPENDS:=+netguard +luci-base +luci-compat
endef

define Package/luci-app-netguard/description
  netguard 的 LuCI 配置界面（需要 luci-compat）。
endef

define Package/luci-app-netguard/install
	$(INSTALL_DIR) $(1)/usr/lib/lua/luci/controller
	$(INSTALL_DIR) $(1)/usr/lib/lua/luci/model/cbi/netguard
	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d
	$(INSTALL_DATA) ./luasrc/controller/netguard.lua $(1)/usr/lib/lua/luci/controller/netguard.lua
	$(INSTALL_DATA) ./luasrc/model/cbi/netguard/settings.lua $(1)/usr/lib/lua/luci/model/cbi/netguard/settings.lua
endef

$(eval $(call BuildPackage,netguard))
$(eval $(call BuildPackage,luci-app-netguard))
