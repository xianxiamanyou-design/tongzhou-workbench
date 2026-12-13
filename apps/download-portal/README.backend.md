# 同舟独立下载入口：后端

这是一个独立的密码保护下载站，使用 Node.js 20 或更新版本的内置模块，无 npm 依赖。它不启动同舟工作台，不提供账号注册、聊天、项目、Agent 或任何 `/api` 服务。下载口令只用于取得安装包，不授予同舟其他服务的权限。

## 文件与页面约定

- `server.mjs`：HTTP 服务、服务端登录会话和下载校验。
- `make-password.mjs`：从标准输入取得口令，生成独立的 scrypt 口令文件；不在输出中显示口令。
- `server.test.mjs`：合成文件和账号的本地检查；不调用模型、不访问云端。
- `publicDirectory/gate.html`：含 `{{CSRF_TOKEN}}` 与 `{{ERROR}}`。表单 `POST /session`，字段只有 `csrf` 与 `password`。
- `publicDirectory/index.html`：含 `{{CSRF_TOKEN}}`。退出表单 `POST /logout`，字段 `csrf`。
- `publicDirectory/portal.css` 与 `logo.svg`：分别通过 `/assets/portal.css` 与 `/assets/logo.svg` 公开。除此以外不自动公开目录中的任何文件；不允许 JavaScript。

模板在启动时载入。不得把真实口令、下载目录或服务器凭据写进 HTML/CSS。页面没有安装包的静态服务器直链：所有下载均经过本服务鉴权。

## 私有配置

配置文件与口令文件都必须是无符号链接的常规文件，不允许组或其他用户读取，建议权限 `0600`。部署使用只读的程序、页面与安装包目录，服务账号不能改写它们。父目录也应由部署管理者控制，不能允许访客或其他低权限程序替换目录。

`PORTAL_CONFIG` 指向配置文件的绝对路径，例如：

```json
{
  "publicOrigin": "https://downloads.example.com",
  "port": 4440,
  "publicDirectory": "/srv/tongzhou-download/current/public",
  "passwordFile": "/etc/tongzhou-download/password.json",
  "downloads": [
    {
      "id": "mac-arm64",
      "path": "/srv/tongzhou-download/packages/tongzhou-C63-mac-arm64.zip",
      "filename": "同舟-C63-Mac-Apple-Silicon.zip",
      "size": 123456,
      "sha256": "替换为已独立核对的64位小写SHA256"
    }
  ]
}
```

上例仅说明格式，不是可直接启动的正式配置。完整清单使用以下四个固定 ID：

| ID | 下载地址 |
| --- | --- |
| `mac-arm64` | `/downloads/mac-arm64` |
| `mac-intel` | `/downloads/mac-intel` |
| `windows-x64` | `/downloads/windows-x64` |
| `checksums` | `/downloads/checksums` |

`checksums` 指向一个已生成并核验的校验清单文件，同样填写它自身的大小和 SHA256。所有配置路径必须为规范化绝对路径，路径各级均不允许符号链接。`filename` 只是下载显示名，不能包含路径或控制字符。

如果设置 `PUBLIC_ORIGIN`，它会覆盖配置内的地址，仍须是准确 HTTPS 来源，不含尾斜线、路径、用户名或密码。生产环境不要设置成 localhost；仅 `http://localhost`、`http://127.0.0.1` 或 `http://[::1]` 允许本机 HTTP 测试。

口令文件格式为 `{"algorithm":"scrypt","salt":"…","hash":"…","N":32768,"r":8,"p":1}`。生成工具的调用形式是 `node make-password.mjs /绝对路径/password.json`，口令由安全的标准输入通道提供；不要把口令放进命令参数、环境变量、终端历史或聊天。工具要求口令为 16–256 个 UTF-8 字节，创建时权限 `0600`，已有文件拒绝覆盖。真正更换口令时应生成新的私有文件、更新配置并重启服务；重启同时使旧会话失效。

## 启动与 HTTPS 代理

```sh
PORTAL_CONFIG=/etc/tongzhou-download/portal.json node /srv/tongzhou-download/current/server.mjs
```

命令行入口只监听 `127.0.0.1`，端口限制为 1024–65535。后台进程应使用独立非特权账号，由服务管理器启动；不能直接开放其内部端口。

HTTPS 由已有反向代理终止。代理必须使用准确 `server_name`，拒绝其他 Host，并覆盖以下请求头；不能原样信任访客提交的这些头：

```nginx
location / {
    client_max_body_size 2k;
    proxy_pass http://127.0.0.1:4440;
    proxy_set_header Host downloads.example.com;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For "";
    proxy_read_timeout 30s;
    proxy_send_timeout 30s;
    proxy_buffering off;
    proxy_cache off;
}
```

这是 HTTPS 虚拟主机中需要合入的片段，不是证书或完整 Nginx 配置。HTTP 入口只做固定 HTTPS 跳转。不得另设 `/downloads` 或 `publicDirectory` 的静态 `alias/root`，否则会绕过后端。若代理前还有 CDN，必须先单独正确配置受信代理和真实 IP；本版不从任意 `X-Forwarded-For` 推测来源。

后端只信任来自 loopback 的代理请求。生产请求须同时具备准确 Host 和 `X-Forwarded-Proto: https`。提交表单还须有准确 Origin，并拒绝跨站 Fetch Metadata。Cookie 使用 `__Host-` 前缀、Secure、HttpOnly、SameSite=Strict、Path=/，无 Domain，不与其他子域共用。

页面使用 `Referrer-Policy: same-origin`，保留浏览器同源表单提交的准确 Origin，向外站导航不发送来源。不能改为 `no-referrer` 后再接受 `Origin: null`：前者会让原生表单丢失可核对的来源，后者会降低来源检查。这里继续拒绝 null、缺失及异源 Origin，并继续检查 CSRF。规范依据：[WHATWG Fetch：添加 Origin 请求头](https://fetch.spec.whatwg.org/#append-a-request-origin-header)。

服务自身只输出固定的启动或失败摘要，不记录 URL、查询、请求体、密码或 Cookie。外围代理也不要记录请求体、Cookie 或完整查询；若需要访问统计，可只保留方法、无查询路径、状态码及必要时间，不复制默认敏感日志配置。

## 行为与资源边界

- 未登录：`GET/HEAD /` 返回口令页；直接下载和校验清单返回 401，且 HEAD 使用同一鉴权。
- 登录成功：一次性表单凭据被消耗，303 固定跳回 `/`，不能由参数改变跳转目标。
- 默认会话有效 8 小时，最多 512 个；登录表单有效 15 分钟，最多 1024 个。同一受信来源最多占用 32 个待登录表单；如果缩小全局容量，单来源配额最多为其四分之一（最小 1）。超过配额返回 429，已有表单仍可使用，其他来源保留容量。匿名 `HEAD /` 不分配表单或 Cookie。Map 保存的是随机令牌的摘要，不保存明文口令。过期自动淘汰；单进程重启即撤销所有会话。
- 每来源 15 分钟最多 10 次口令校验；最多同时执行两次 scrypt。每份表单最多 2048 字节，口令最多 256 字节，请求头最多 8192 字节。
- 每个文件最大 32 MiB，清单合计最大 64 MiB；最多两个正在处理的下载。在读取前开始监听响应结束和断开，客户端在校验途中关闭也会释放下载位置。完整文件校验通过后才发送，避免把一半未核实的安装包交给用户。文件过大时停止，后续扩容需要重新评估策略。
- 启动及每次下载均检查常规文件、路径无符号链接、准确大小和 SHA256。缺失、替换、读取过程中变化或篡改返回 503，不能降级为不校验下载；不在响应中暴露本地路径。
- 缓存被关闭，页面禁止被框架嵌入，CSP 不允许脚本或外部连接。未知路由、查询参数、编码路径和 `/api` 都返回 404。
- 不支持断点续传、Range、跨进程共享会话或公开注册。分享给朋友的口令可被转发，因此它是“小范围共享访问”而不是独立用户身份或一次性邀请。不能将它描述成个人账号权限系统。

## 验证

在项目根目录执行：

```sh
node --check apps/download-portal/server.mjs
node --check apps/download-portal/make-password.mjs
node --test apps/download-portal/server.test.mjs
```

测试会在系统临时目录创建中文与空格路径、合成模板/安装包/口令，结束后删除这些测试文件。覆盖未登录直链、正确/错误口令、CSRF、限流、退出/过期、重复提交、重启失效、路径与资源白名单、真实文件摘要、篡改/缺失/符号链接和私有文件权限；另验证重复匿名 HEAD 不占表单容量、单来源不能耗尽全局表单，以及两次校验中断后仍可正常下载。

这些是本机 HTTP 及模拟 loopback HTTPS 代理头验证，不代替正式域名证书、Nginx 防直连、真实浏览器 Cookie、三个正式安装包和云端部署验收。上线时须另外完成这些检查，且不能用 `-k` 或关闭证书验证冒充正式 HTTPS 通过。
