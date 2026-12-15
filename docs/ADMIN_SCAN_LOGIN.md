# 打卡机管理后台扫码登录

管理后台打开后显示微信小程序码、来源域名和六位数字，五分钟内有效。用微信扫一扫，或从「不加班」小程序的后台扫码入口进入。核对电脑地址栏、手机上的来源和两端六位数字。只确认本人发起且信息一致的请求。点击「确认是我登录」后，电脑自动进入后台。点击取消、刷新或超时后，旧码失效。

## 发布前检查

1. 核实至少一个可用的「不加班」微信账号能取得现有的 root 身份。按当前微信身份规则实时判断权限，root 对应后台 admin，manager 对应 device_manager 且仅能管理分配给自己的设备。普通用户不能登录。生产不接受密码登录，旧密码会话和旧二维码登录会话均需重新扫码。
2. 核实主小程序的 `WECHAT_APP_ID`、`WECHAT_APP_SECRET`、微信接口调用权限、接口 IP 白名单及小程序 request 合法域名 `https://c.4mr.cn`。生产来源设置 `ADMIN_SCAN_LOGIN_ORIGIN=https://c.4mr.cn`，所有节点保持一致。
3. 先上传含 `pages/auth/confirm` 的小程序，使用隔离环境的 `ADMIN_LOGIN_ENV_VERSION=trial` 或 `develop` 验证相应体验版或开发版。测试微信账号需要对应版本的访问权限。正式版发布后，生产设置 `release`（默认），会检查页面是否已发布。
4. 协调切换全部 Node API 实例和独立的 `checkin-frontend`。保留原有的数据库、认证 Redis、JWT 签名密钥与 issuer。旧 Yii、旧 Node 的扫码协议不兼容。此次改动复用原有扫码表，无新增迁移。已有工程的其他迁移见[部署说明](DEPLOYMENT.md)。
5. 在实机分别验证管理员确认、取消、非管理员拒绝和电脑退出后再扫码。若微信返回错误，检查主 AppID、版本和页面路径，不会降级为普通二维码。

## 接口与状态

- 浏览器用 `X-Admin-Scan-Owner` 请求 `POST /admin-api/scan-login/tickets`，获得 `ticketId, qrImage, origin, confirmationCode, expiresAt`。图片由微信生成。小程序码只传入随机的 32 位十六进制 scene。数据库保留摘要，前半段用作票据 ID，完整摘要与浏览器凭据摘要共同生成固定六位字符串。浏览器凭据、管理令牌和数字均不写进 scene。
- 小程序使用主应用的 v2 微信身份，向 `POST /v2/web-login/scan` 提交 `{scene}`。服务端校验角色后将 pending 改成 scanned，将当前用户记录到已有的 `approved_user_id`，此时 `approved_at` 仍为空。同一个账号可以重新核验，其他账号不能接管。返回 `status, origin, confirmationCode, expiresAt`。
- 仅在用户点击后向 `POST /v2/web-login/confirm` 提交 `{scene, approved, confirmationCode}`。服务端再次校验角色、扫码账号、六位数字、来源、有效期和状态。确认写入 approved 和确认时间，取消写入 cancelled。旧的 `/v2/web-login/tickets/:id/approve` 在认证后返回 410。
- 发起浏览器轮询 `GET /admin-api/scan-login/tickets/:id`。仅 approved 可通过 `POST /admin-api/scan-login/tickets/:id/consume` 兑换一次现有管理 JWT。取消用 `POST /admin-api/scan-login/tickets/:id/cancel`。刷新时同一浏览器的旧票据会被取消。浏览器和小程序的对外请求路径均由网关增加 `/api` 前缀。
