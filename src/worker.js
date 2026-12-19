/**
 * 个人笔记 · 全站 Worker
 * ---------------------------------------------------------------------------
 * 一个 Worker 同时干两件事：
 *   1. 静态资源：首页、3D 游戏页、CSS、GLB 模型 —— 直接从磁盘读，不进数据库
 *   2. 后台接口：/admin 写文章、/api/* 存取数据 —— 落进 D1 数据库
 *
 * 为什么不用 Cloudflare Pages：Pages 只能放死文件，Pages Functions 又要另一套
 * 部署流程。一个 Worker 全包，域名、部署、回滚都是一处。
 */

import { Hono } from 'hono'
import { getContent } from './content.js'
import { renderMarkdown } from './markdown.js'
import importedPosts from './import-data.js'

const app = new Hono()

/* ==========================================================================
   一、登录鉴权
   --------------------------------------------------------------------------
   密码用 HMAC 签一个 7 天有效的令牌，存在浏览器的 cookie 里。
   密码本身永远不出现在 HTML 或接口里。
   ========================================================================== */

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  return crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))
}

async function makeToken(secret) {
  const exp = Date.now() + 7 * 24 * 3600 * 1000
  const payload = btoa(JSON.stringify({ exp }))
  return payload + '.' + b64url(await hmac(secret, payload))
}

async function verifyToken(token, secret) {
  try {
    const [p, s] = String(token).split('.')
    if (!p || !s) return false
    if (b64url(await hmac(secret, p)) !== s) return false
    return JSON.parse(atob(p)).exp > Date.now()
  } catch {
    return false
  }
}

/** 从 cookie 里取令牌；前端和 API 用同一套鉴权，不用 localStorage */
async function isAuthed(c) {
  const raw = c.req.header('cookie') || ''
  const m = raw.match(/(?:^|;\s*)pn_token=([^;]+)/)
  return m ? verifyToken(decodeURIComponent(m[1]), c.env.ADMIN_PASSWORD) : false
}

const requireAuth = async (c, next) => {
  if (!(await isAuthed(c))) return c.json({ error: '未登录或登录已过期' }, 401)
  await next()
}

/* ==========================================================================
   二、数据库
   ========================================================================== */

/** 建表。D1 的 exec() 对多行 SQL 容易截断，所以压成单行一条条跑。 */
let schemaReady = false
async function ensureSchema(db) {
  if (schemaReady) return
  await db.exec('CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, category TEXT NOT NULL DEFAULT \'notes\', summary TEXT NOT NULL DEFAULT \'\', content TEXT NOT NULL DEFAULT \'\', cover TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)')
  await db.exec('CREATE INDEX IF NOT EXISTS idx_posts_cat ON posts(category, created_at DESC)')
  // 2026-12-15：留言板。访客无需登录即可留言，ip/ua 只用于限流，不对外显示。
  await db.exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, content TEXT NOT NULL, ip TEXT, ua TEXT, created_at INTEGER NOT NULL)')
  await db.exec('CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(created_at DESC)')
  // 2026-12-15：留言回复。老库已有 messages 表，用 ALTER 迁移；重复执行会报「列已存在」，忽略即可。
  for (const col of ["ALTER TABLE messages ADD COLUMN reply TEXT NOT NULL DEFAULT ''", 'ALTER TABLE messages ADD COLUMN replied_at INTEGER']) {
    try { await db.exec(col) } catch {}
  }
  // 2026-12-15：模块顺序。导航顺序存在 settings 表里，默认「旅行/运动/笔记/参观/关于/留言板」，
  // 后台可调；老库建表即可，没有记录时用默认值。
  await db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  // 2026-12-15：留言评论区。每条留言下可有多条评论，访客直接评论，站长在后台回复。
  await db.exec('CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, is_owner INTEGER NOT NULL DEFAULT 0, ip TEXT, ua TEXT, created_at INTEGER NOT NULL)')
  await db.exec('CREATE INDEX IF NOT EXISTS idx_comments_msg ON comments(message_id, created_at)')
  // 老数据迁移：以前站长回复存在 messages.reply，转成一条 is_owner=1 的评论，避免回复丢失。
  await db.exec("INSERT INTO comments (message_id, name, content, is_owner, created_at) SELECT id, '站长', reply, 1, COALESCE(replied_at, created_at) FROM messages WHERE reply IS NOT NULL AND reply<>'' AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.message_id=messages.id AND c.is_owner=1 AND c.content=messages.reply)")
  // 2026-12-16：文章评论区。每篇文章（按 slug）下可有多条评论，任意访客都能回复任意楼层。
  // parent_id 指向被回复的评论；reply_to 存被回复者昵称，用于显示「回复 @某人」。
  await db.exec('CREATE TABLE IF NOT EXISTS post_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL, parent_id INTEGER NOT NULL DEFAULT 0, reply_to TEXT NOT NULL DEFAULT \'\', name TEXT NOT NULL, content TEXT NOT NULL, is_owner INTEGER NOT NULL DEFAULT 0, ip TEXT, ua TEXT, created_at INTEGER NOT NULL)')
  await db.exec('CREATE INDEX IF NOT EXISTS idx_post_comments_slug ON post_comments(slug, created_at, id)')
  // 2026-10-22：这篇改过标题，把库里的旧值迁过来。
  // 只在标题还是旧文案时才改，用户手动改过的不覆盖；重复执行也安全。
  await db.exec("UPDATE posts SET title='如何区分波音、空客和商飞的客机' WHERE slug='note-plane-spotting' AND title='眼力大挑战：认出 A320、B737 和 C919'")
  // 2026-12-12：上海历史卫星图是独立静态页（原图存 R2，不进 /post/）。
  // 这里给它一条列表记录，让它和其它笔记一样出现在栏目与搜索结果里；
  // cover 留空，走「无封面显示标题首字」的规则。slug 已存在就不动用户改过的内容。
  await db.exec("INSERT INTO posts (slug,title,category,summary,content,cover,created_at,updated_at) SELECT 'note-shanghai-satellite','上海历史卫星图','notes','1980、1994、2000、2010 四张上海历史卫星影像，按年份从早到晚排列，可查看大图并下载原图。','',NULL,1797061945296,1797061945296 WHERE NOT EXISTS (SELECT 1 FROM posts WHERE slug='note-shanghai-satellite')")
  schemaReady = true
}

/** 分类白名单：与前台栏目一一对应，防止写错分类导致文章不显示 */
const CATEGORIES = {
  notes: '笔记',
  travel: '旅行',
  sports: '运动',
  visit: '参观'
}

/** 导航模块清单：id 对应各页面的 data-module，label 是显示名 */
const NAV_MODULES = [
  { id: 'travel',    label: '旅行',   href: '/', key: 'index' },
  { id: 'guestbook', label: '留言板', href: '/guestbook', key: 'guestbook' },
  { id: 'sports',    label: '运动',   href: '/sports', key: 'sports' },
  { id: 'notes',     label: '笔记',   href: '/notes', key: 'notes' },
  { id: 'visit',     label: '参观',   href: '/visit', key: 'visit' },
  { id: 'about',     label: '关于',   href: '/about', key: 'about' }
]
// 默认顺序：留言板挪到最后（用户 2026-12-15 要求）
const NAV_DEFAULT = NAV_MODULES.map((m) => m.id).filter((id) => id !== 'guestbook').concat(['guestbook'])

const slugify = (s) =>
  String(s)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)

/* ==========================================================================
   三、后台页面 /admin
   ========================================================================== */

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  )
}

const ADMIN_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>写作后台 · 个人笔记</title>
<link rel="stylesheet" href="/assets/editor/easymde.min.css">
<style>
  :root{
    --bg:#f7f9fc; --card:#fff; --fg:#1f2933; --muted:#5b6b7b;
    --line:#dce4ee; --blue:#15457a; --sky:#e9f1fb; --red:#c0392b; --green:#1d9e75;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
       background:var(--bg);color:var(--fg);line-height:1.7;font-size:15px;-webkit-font-smoothing:antialiased}
  .top{background:var(--blue);color:#fff;padding:14px 0;position:sticky;top:0;z-index:20}
  .top-in{max-width:1100px;margin:0 auto;padding:0 20px;display:flex;align-items:center;gap:14px}
  .top h1{font-size:17px;font-weight:600;flex:1}
  .top a{color:#cfe0f2;font-size:14px;text-decoration:none}
  .top a:hover{color:#fff}
  .btn{background:var(--blue);color:#fff;border:none;border-radius:9px;padding:9px 18px;
       font-size:15px;font-family:inherit;cursor:pointer;font-weight:500}
  .btn:hover{background:#0d2f57}
  .btn.ghost{background:transparent;border:1px solid rgba(255,255,255,.45);color:#fff}
  .btn.ghost:hover{background:rgba(255,255,255,.14)}
  .btn.mini{padding:5px 12px;font-size:13px;border-radius:7px}
  .btn.danger{background:var(--red)}
  .btn:disabled{opacity:.5;cursor:not-allowed}
  main{max-width:1100px;margin:0 auto;padding:26px 20px 70px}
  .panel{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px;margin-bottom:22px}
  .panel h2{font-size:18px;margin-bottom:4px;font-weight:600}
  .hint{color:var(--muted);font-size:13px;margin-bottom:18px}
  label{display:block;font-size:13px;color:var(--muted);margin:16px 0 6px;font-weight:500}
  input,select,textarea{width:100%;background:#fff;border:1px solid var(--line);border-radius:9px;
       padding:11px 13px;font-size:15px;font-family:inherit;color:var(--fg);line-height:1.6}
  input:focus,select:focus,textarea:focus{outline:2px solid var(--sky);border-color:var(--blue)}
  textarea{resize:vertical;min-height:260px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px}
  .row{display:grid;grid-template-columns:1fr 1fr;gap:16px}
  @media(max-width:700px){.row{grid-template-columns:1fr}}
  .acts{display:flex;gap:10px;align-items:center;margin-top:22px;flex-wrap:wrap}
  .msg{font-size:14px;color:var(--muted)}
  .msg.ok{color:var(--green)}
  .msg.err{color:var(--red)}
  .list-item{display:flex;justify-content:space-between;align-items:center;gap:14px;
       padding:13px 0;border-bottom:1px solid var(--line)}
  .list-item:last-child{border-bottom:none}
  .list-item .t{font-size:16px;font-weight:500}
  .list-item .m{font-size:13px;color:var(--muted);margin-top:2px}
  .tag{display:inline-block;background:var(--sky);color:var(--blue);border-radius:999px;
       padding:1px 10px;font-size:12px;margin-left:8px;vertical-align:2px}
  .empty{color:var(--muted);text-align:center;padding:34px 0;font-size:14px}
  .box{max-width:400px;margin:90px auto;text-align:center}
  .box h1{font-size:22px;margin-bottom:8px}
  .box p{color:var(--muted);margin-bottom:24px;font-size:14px}
  .tabs{display:flex;gap:8px;margin-bottom:18px;flex-wrap:wrap}
  .tabs button{background:#fff;border:1px solid var(--line);border-radius:8px;padding:7px 15px;
       font-size:14px;font-family:inherit;cursor:pointer;color:var(--muted)}
  .tabs button.on{background:var(--blue);border-color:var(--blue);color:#fff}
  /* 封面上传区 */
  .drop{border:2px dashed var(--line);border-radius:10px;padding:18px;text-align:center;
       color:var(--muted);font-size:14px;cursor:pointer;transition:.15s;background:#fbfdff}
  .drop:hover,.drop.over{border-color:var(--blue);background:var(--sky);color:var(--blue)}
  .drop .big{font-size:15px;color:var(--fg);margin-bottom:3px}
  .cover-prev{display:none;margin-top:12px;align-items:center;gap:12px}
  .cover-prev img{max-width:180px;max-height:110px;border-radius:8px;border:1px solid var(--line);background:#fff}
  .cover-prev .u{font-size:12px;color:var(--muted);word-break:break-all}
  /* EasyMDE 编辑器微调，贴合后台配色 */
  .EasyMDEContainer .editor-toolbar{border-color:var(--line);border-radius:10px 10px 0 0}
  .EasyMDEContainer .CodeMirror{border:1px solid var(--line);border-top:none;border-radius:0 0 10px 10px;font-size:15px;line-height:1.7}
  .EasyMDEContainer .CodeMirror.drag-over{outline:2px dashed var(--blue);outline-offset:-4px;background:var(--sky-soft)}
  .EasyMDEContainer .editor-toolbar button{border-radius:5px}
  .EasyMDEContainer .editor-toolbar i.separator{margin:0 6px}
  .EasyMDEContainer .editor-toolbar button.mde-video{font-size:0}
  .EasyMDEContainer .editor-toolbar button.mde-video::after{content:'视频';font-size:13px}
  .EasyMDEContainer .editor-toolbar button.mde-attachment{font-size:0}
  .EasyMDEContainer .editor-toolbar button.mde-attachment::after{content:'附件';font-size:13px}
  /* 顶部加载进度条 */
  .progress{position:fixed;top:0;left:0;right:0;height:3px;z-index:9999;
       pointer-events:none;opacity:0;transition:opacity .25s}
  .progress.on{opacity:1}
  .progress i{display:block;height:100%;width:0;
       background:linear-gradient(90deg,#4c8df6,#15457a);
       box-shadow:0 0 8px rgba(21,69,122,.45);transition:width .3s ease}
  /* 文章搜索 */
  .search{display:flex;gap:10px;align-items:center;margin-bottom:16px;flex-wrap:wrap}
  .search input{max-width:360px}
  .search .clear{background:#fff;border:1px solid var(--line);border-radius:8px;
       padding:8px 13px;font-size:13px;color:var(--muted);cursor:pointer;font-family:inherit}
  .search .clear:hover{border-color:var(--blue);color:var(--blue)}
  /* 草稿弹窗 */
  .modal{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:10000;
       display:none;align-items:center;justify-content:center;padding:20px}
  .modal.on{display:flex}
  .modal-card{background:#fff;border-radius:14px;width:100%;max-width:560px;
       max-height:80vh;overflow:auto;padding:20px 22px}
  .modal-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
  .modal-head h3{font-size:18px;font-weight:600}
  .draft-item{display:flex;align-items:center;justify-content:space-between;gap:12px;
       padding:13px 0;border-bottom:1px solid var(--line);cursor:pointer}
  .draft-item:last-child{border-bottom:none}
  .draft-item:hover .t{color:var(--blue)}
  .draft-item .t{font-size:16px;font-weight:500}
  .draft-item .m{font-size:12px;color:var(--muted);margin-top:3px}
  /* 留言管理 */
  .msg-item{padding:14px 0;border-bottom:1px solid var(--line)}
  .msg-item:last-child{border-bottom:none}
  .msg-item .head{display:flex;align-items:center;gap:10px;margin-bottom:7px;flex-wrap:wrap}
  .msg-item .n{font-weight:600;color:var(--blue);font-size:15px}
  .msg-item .t{font-size:12px;color:var(--muted)}
  .msg-item .badge{font-size:12px;border-radius:999px;padding:1px 10px;font-weight:500}
  .msg-item .badge.no{background:#fdecea;color:#c0392b}
  .msg-item .badge.yes{background:#e6f7f1;color:#137a5a}
  .msg-item .text{font-size:14px;white-space:pre-wrap;word-break:break-word;margin-bottom:10px}
  .msg-item .reply-box{display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap}
  .msg-item .reply-box textarea{flex:1 1 320px;min-height:70px;resize:vertical;font-size:14px}
  .msg-item .reply-box .acts{display:flex;flex-direction:column;gap:6px;margin:0}
  /* 模块顺序 */
  .nav-order-list{display:grid;gap:8px;max-width:440px}
  .nav-order-row{display:flex;align-items:center;gap:10px;background:#fbfdff;
       border:1px solid var(--line);border-radius:9px;padding:10px 13px}
  .nav-order-row .h{font-size:13px;color:var(--muted);width:20px}
  .nav-order-row .name{flex:1;font-weight:500}
  .nav-order-row .path{font-size:12px;color:var(--muted)}
  .nav-order-row .mv{display:flex;flex-direction:column;gap:3px}
  .nav-order-row .mv button{background:#fff;border:1px solid var(--line);border-radius:5px;
       width:28px;height:23px;line-height:1;cursor:pointer;color:var(--blue);font-size:13px;font-family:inherit}
  .nav-order-row .mv button:hover:not(:disabled){border-color:var(--blue);background:var(--sky)}
  .nav-order-row .mv button:disabled{opacity:.35;cursor:not-allowed}
</style>
</head>
<body>

<div class="progress" id="progress"><i></i></div>

<div class="top"><div class="top-in">
  <h1>写作后台</h1>
  <a href="/" target="_blank">查看网站 ↗</a>
  <button class="btn ghost mini" id="logoutBtn" style="display:none">退出登录</button>
</div></div>

<main>
  <div class="box" id="loginBox" style="display:none">
    <h1>请输入管理员密码</h1>
    <p>密码是你在部署时自己设定的那一串，忘了可以重新设定。</p>
    <input id="pw" type="password" placeholder="管理员密码" autocomplete="current-password">
    <div class="acts" style="justify-content:center">
      <button class="btn" id="loginBtn">登录</button>
      <span class="msg" id="loginMsg"></span>
    </div>
  </div>

  <div id="app" style="display:none">
    <div class="panel">
      <h2 id="formTitle">写新文章</h2>
      <div class="hint">带 * 的是必填。分类决定它出现在前台哪个栏目。</div>
      <input type="hidden" id="editId">
      <div class="row">
        <div>
          <label>所属分类 *</label>
          <select id="category">
            <option value="notes">笔记</option>
            <option value="travel">旅行</option>
            <option value="sports">运动</option>
            <option value="visit">参观</option>
          </select>
        </div>
        <div>
          <label>发布日期（留空用今天）</label>
          <input id="pubdate" type="date">
        </div>
      </div>
      <label>标题 *</label>
      <input id="title" placeholder="例如：首飞 C919 体验">
      <label>摘要（列表页显示的一句话）</label>
      <input id="summary" placeholder="用一两句话概括，读者靠它决定要不要点进去">
      <label>封面图（可留空）</label>
      <div class="drop" id="drop">
        <div class="big">把图片拖到这里，或点击选择文件上传</div>
        <div>支持 jpg / png / webp / gif，单张不超过 5MB</div>
      </div>
      <input type="file" id="coverFile" accept="image/jpeg,image/png,image/webp,image/gif" style="display:none">
      <div class="cover-prev" id="coverPrev">
        <img id="coverImg" alt="封面预览">
        <div style="flex:1;min-width:0">
          <div class="u" id="coverUrlText"></div>
          <button type="button" class="btn mini" id="coverClear"
                  style="background:#fff;color:var(--red);border:1px solid var(--line);margin-top:6px">移除封面</button>
        </div>
      </div>
      <input type="hidden" id="cover">
      <label>正文 *</label>
      <textarea id="content" placeholder="支持 Markdown 语法：&#10;&#10;## 二级标题&#10;- 列表项&#10;**加粗**&#10;[链接](https://...)&#10;> 引用"></textarea>
      <div class="hint" style="margin:8px 0 0">图片、视频、附件（PDF / Word / Excel / 压缩包等）可以直接拖进编辑区上传，也可以用工具栏对应按钮选文件。单个附件不超过 50MB。</div>
      <div class="acts">
        <button class="btn" id="saveBtn">发布文章</button>
        <button class="btn ghost" id="saveDraftBtn" style="background:#fff;border-color:var(--line);color:var(--fg)">保存草稿</button>
        <button class="btn ghost" id="resetBtn" style="background:#fff;border-color:var(--line);color:var(--fg)">清空重写</button>
        <button class="btn ghost" id="draftBtn" style="background:#fff;border-color:var(--line);color:var(--blue)">编辑草稿</button>
        <span class="msg" id="saveMsg"></span>
      </div>
    </div>

    <div class="panel">
      <h2>已发布的文章</h2>
      <div class="hint">点「编辑」可以修改已发布的文章，改完再点一次发布即可覆盖。</div>
      <div class="acts" style="margin:0 0 16px">
        <button class="btn mini" id="importBtn"
                style="background:#fff;color:var(--blue);border:1px solid var(--line)">导入原有文章</button>
        <span class="msg" id="importMsg"></span>
      </div>
      <div class="search">
        <input id="searchInput" type="search" placeholder="搜索标题、摘要或正文…" autocomplete="off">
        <button class="clear" id="searchClear" type="button">清除</button>
      </div>
      <div class="tabs" id="catTabs">
        <button class="on" data-cat="">全部</button>
        <button data-cat="notes">笔记</button>
        <button data-cat="travel">旅行</button>
        <button data-cat="sports">运动</button>
        <button data-cat="visit">参观</button>
      </div>
      <div id="list"><div class="empty">加载中…</div></div>
    </div>

    <div class="panel">
      <h2>留言板管理</h2>
      <div class="hint">每条留言下可有多条评论：访客在前台追加，站长在此回复；可单独删除评论或整条留言。前端按是否有站长回复显示颜色：未回复红、已回复绿。</div>
      <div class="acts" style="margin:0 0 14px">
        <button class="btn mini" id="msgRefreshBtn"
                style="background:#fff;color:var(--blue);border:1px solid var(--line)">刷新留言</button>
        <span class="msg" id="msgAdminMsg"></span>
      </div>
      <div id="msgAdminList"><div class="empty">加载中…</div></div>
    </div>

    <div class="panel">
      <h2>模块顺序</h2>
      <div class="hint">调整导航栏里各模块的先后，保存后刷新网站即可看到。默认顺序为旅行、运动、笔记、参观、关于、留言板。</div>
      <div class="acts" style="margin:0 0 14px">
        <button class="btn mini" id="navOrderSave"
                style="background:var(--blue);color:#fff">保存顺序</button>
        <button class="btn mini" id="navOrderReset"
                style="background:#fff;color:var(--blue);border:1px solid var(--line)">恢复默认</button>
        <span class="msg" id="navOrderMsg"></span>
      </div>
      <div class="nav-order-list" id="navOrderList"><div class="empty">加载中…</div></div>
    </div>

    <div class="panel">
      <h2>搜索引擎收录</h2>
      <div class="hint">站点已自动生成 <a href="/sitemap.xml" target="_blank" rel="noopener">sitemap.xml</a> 与 <a href="/robots.txt" target="_blank" rel="noopener">robots.txt</a>。首次收录请到 <a href="https://www.bing.com/webmasters" target="_blank" rel="noopener noreferrer">Bing Webmaster Tools</a> 验证站点并提交 sitemap；之后新发文点下面按钮即可通过 IndexNow 主动通知 Bing 抓取。</div>
      <div class="acts" style="margin:0 0 14px">
        <button class="btn mini" id="indexnowBtn"
                style="background:var(--blue);color:#fff">提交给 Bing 抓取</button>
        <span class="msg" id="indexnowMsg"></span>
      </div>
      <button type="button" class="btn mini" id="indexnowCopy"
              style="background:#fff;color:var(--blue);border:1px solid var(--line)">复制 sitemap 地址</button>
    </div>

    <div class="panel">
      <h2>文章评论管理</h2>
      <div class="hint">全站文章下的评论与回复。删除不可恢复；删除某条后，它的回复会挂到上一层。</div>
      <div class="acts" style="margin:0 0 14px">
        <button class="btn mini" id="pcAdminRefresh"
                style="background:#fff;color:var(--blue);border:1px solid var(--line);margin-top:6px">刷新评论</button>
        <span class="msg" id="pcAdminMsg"></span>
      </div>
      <div id="pcAdminList"><div class="empty">加载中…</div></div>
    </div>
  </div>
</main>

<div class="modal" id="draftModal">
  <div class="modal-card">
    <div class="modal-head">
      <h3>选择草稿</h3>
      <button type="button" class="btn mini" id="draftClose"
              style="background:#fff;color:var(--muted);border:1px solid var(--line)">关闭</button>
    </div>
    <div id="draftList"><div class="empty">加载中…</div></div>
  </div>
</div>

<script src="/assets/editor/easymde.min.js"></script>
<script>
const $ = (id) => document.getElementById(id)
const CAT = { notes:'笔记', travel:'旅行', sports:'运动', visit:'参观' }
let filter = ''
let CACHE_IDS = {}

// ---- 插入视频：贴链接或上传本地视频 ----
function insertAtCursor(ed, text) {
  var cm = ed.codemirror
  cm.replaceSelection(text)
  cm.focus()
}
function insertImage(ed) {
  var inp = document.createElement('input')
  inp.type = 'file'
  inp.accept = 'image/jpeg,image/png,image/webp,image/gif'
  inp.onchange = function (e) {
    var f = e.target.files[0]
    if (!f) return
    uploadFile(f).then(function (u) {
      insertAtCursor(ed, '![' + (f.name || '图片') + '](' + u + ')')
    }).catch(function (err) {
      alert('上传失败：' + err.message)
    })
  }
  inp.click()
}
function insertVideo(ed) {
  var inp = document.createElement('input')
  inp.type = 'file'
  inp.accept = 'video/mp4,video/webm,video/ogg'
  inp.onchange = function (e) {
    var f = e.target.files[0]
    if (!f) return
    uploadFile(f).then(function (u) {
      insertAtCursor(ed, '![视频](' + u + ')')
    }).catch(function (err) {
      alert('上传失败：' + err.message)
    })
  }
  inp.click()
}
// ---- 插入附件：PDF / Word / 压缩包等，上传后在光标处插入下载链接 ----
function fmtSize(n) {
  if (!n) return ''
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}
function attachLabel(d, fallback) {
  var name = d.name || fallback || '附件'
  var size = fmtSize(d.size)
  return '[📎 ' + name + (size ? ' · ' + size : '') + '](' + d.url + ')'
}
function uploadAttachment(file) {
  var fd = new FormData(); fd.append('file', file)
  return fetch('/api/admin/upload-attachment', { method: 'POST', credentials: 'same-origin', body: fd })
    .then(function (r) {
      return r.json().catch(function () { return { error: '上传失败' } }).then(function (d) {
        if (!r.ok || d.error) throw new Error(d.error || '上传失败')
        d.name = d.name || file.name
        d.size = d.size || file.size
        return d
      })
    })
}
function insertAttachment(ed) {
  var inp = document.createElement('input')
  inp.type = 'file'
  inp.accept = '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.md,.csv,.zip,.rar,.7z,.json,.xml,.epub,.mp3,.wav,.m4a'
  inp.onchange = function (e) {
    var f = e.target.files[0]
    if (!f) return
    uploadAttachment(f).then(function (d) {
      insertAtCursor(ed, attachLabel(d, f.name))
    }).catch(function (err) {
      alert('附件上传失败：' + err.message)
    })
  }
  inp.click()
}

// ---- 正文编辑器（EasyMDE，开源 Markdown 编辑器）----
let mde = null
if (typeof EasyMDE !== 'undefined') {
  mde = new EasyMDE({
    element: $('content'),
    spellChecker: false,
    status: false,
    minHeight: '320px',
    placeholder: '支持 Markdown：## 标题、**加粗**、- 列表、> 引用、![图片]',
    // 不开 EasyMDE 自带的 uploadImage：
    //   1. 它的图片按钮只会插入 ![](https://) 占位符，不走上传
    //   2. 它会自己绑一套 drop/paste，和下面的自定义拖拽重复上传
    // 图片/视频统一用自定义按钮 + 拖拽 + 粘贴。
    toolbar: ['bold','italic','heading','|','unordered-list','ordered-list','|','link',{ name:'image', action:insertImage, className:'fa fa-image', title:'上传图片（也可以直接拖进正文）' },{ name:'video', action:insertVideo, className:'mde-video', title:'上传视频（也可以直接拖进正文）' },{ name:'attachment', action:insertAttachment, className:'mde-attachment', title:'添加附件：PDF / Word / Excel / 压缩包等（也可以直接拖进正文）' },'table','code','quote','|','preview','side-by-side','|','guide']
  })
}
function getBody() { return mde ? mde.value() : $('content').value }
function setBody(v) { if (mde) mde.value(v || ''); else $('content').value = v || '' }

// ---- 正文区拖拽上传：图片、视频直接拖进编辑器 ----
function handleEditorFile(f) {
  var type = f.type || ''
  var isImage = type.indexOf('image/') === 0
  var isVideo = type.indexOf('video/') === 0
  if (isImage || isVideo) {
    uploadFile(f).then(function (u) {
      if (isVideo) insertAtCursor(mde, '![视频](' + u + ')')
      else insertAtCursor(mde, '![' + (f.name || '图片') + '](' + u + ')')
    }).catch(function (err) {
      alert((isVideo ? '视频' : '图片') + '上传失败：' + err.message)
    })
    return
  }
  // 其它文件一律当附件上传，插入下载链接
  uploadAttachment(f).then(function (d) {
    insertAtCursor(mde, attachLabel(d, f.name))
  }).catch(function (err) {
    alert('附件上传失败：' + err.message)
  })
}

if (mde) {
  var cmEl = mde.codemirror.getWrapperElement()
  ;['dragover', 'dragenter'].forEach(function (ev) {
    cmEl.addEventListener(ev, function (e) {
      var dt = e.dataTransfer
      if (!dt || !dt.types || dt.types.indexOf('Files') < 0) return
      e.preventDefault()
      dt.dropEffect = 'copy'
      cmEl.classList.add('drag-over')
    })
  })
  ;['dragleave', 'dragend'].forEach(function (ev) {
    cmEl.addEventListener(ev, function () { cmEl.classList.remove('drag-over') })
  })
  cmEl.addEventListener('drop', function (e) {
    var files = e.dataTransfer && e.dataTransfer.files
    if (!files || !files.length) return // 普通文字拖拽交给编辑器自己处理
    e.preventDefault()
    cmEl.classList.remove('drag-over')
    for (var i = 0; i < files.length; i++) handleEditorFile(files[i])
  })
  // 截图后直接 Ctrl+V 也能上传
  cmEl.addEventListener('paste', function (e) {
    var files = e.clipboardData && e.clipboardData.files
    if (!files || !files.length) return
    e.preventDefault()
    for (var i = 0; i < files.length; i++) handleEditorFile(files[i])
  })
}

// ---- 封面上传（拖拽 / 点击，存到 R2，返回 /img/...）----
function setCover(url) {
  $('cover').value = url || ''
  if (url) { $('coverImg').src = url; $('coverUrlText').textContent = url; $('coverPrev').style.display = 'flex' }
  else { $('coverPrev').style.display = 'none'; $('coverImg').removeAttribute('src') }
}
function uploadFile(file) {
  var fd = new FormData(); fd.append('file', file)
  return fetch('/api/admin/upload', { method: 'POST', credentials: 'same-origin', body: fd })
    .then(function (r) {
      return r.json().catch(function () { return { error: '上传失败' } }).then(function (d) {
        if (!r.ok || d.error) throw new Error(d.error || '上传失败')
        return d.url
      })
    })
}
var drop = $('drop')
drop.onclick = function () { $('coverFile').click() }
$('coverFile').onchange = function (e) { if (e.target.files[0]) handleCover(e.target.files[0]); e.target.value = '' }
;['dragover','dragenter'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over') }) })
;['dragleave','drop'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over') }) })
drop.addEventListener('drop', function (e) {
  var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]
  if (f) handleCover(f)
})
function handleCover(f) {
  var tip = drop.querySelector('.big'); var old = tip.textContent
  tip.textContent = '上传中：' + f.name
  uploadFile(f).then(function (url) { setCover(url); tip.textContent = '上传成功，可再点替换' })
    .catch(function (err) { tip.textContent = old; $('saveMsg').textContent = '封面上传失败：' + err.message; $('saveMsg').className = 'msg err' })
    .finally(function () { setTimeout(function () { tip.textContent = '把图片拖到这里，或点击选择文件上传' }, 2500) })
}
$('coverClear').onclick = function () { setCover('') }

// 后台页面里的 HTML 片段是拼出来的，拼之前必须转义，
// 否则文章标题里带尖括号就会把页面结构搞坏
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]
  })
}

async function api(path, opts) {
  opts = opts || {}
  opts.credentials = 'same-origin'
  // GET 不需要 Content-Type，带上反而会让某些环境预检失败
  if (opts.method && opts.method !== 'GET') {
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {})
  }
  const r = await fetch(path, opts)
  if (r.status === 401) { showLogin(); throw new Error('未登录') }
  return r.json()
}

function showLogin() {
  $('loginBox').style.display = ''
  $('app').style.display = 'none'
  $('logoutBtn').style.display = 'none'
}
function showApp() {
  $('loginBox').style.display = 'none'
  $('app').style.display = ''
  $('logoutBtn').style.display = ''
}

$('loginBtn').onclick = async () => {
  const pw = $('pw').value
  if (!pw) return
  $('loginBtn').disabled = true
  try {
    const r = await fetch('/api/login', {
      method:'POST', credentials:'same-origin',
      headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ password: pw })
    })
    if (r.ok) { $('pw').value=''; showApp(); load(); loadAdminMessages(); loadNavOrder(); loadPostComments() }
    else { $('loginMsg').textContent = '密码不对，再试一次'; $('loginMsg').className='msg err' }
  } catch (e) {
    $('loginMsg').textContent = '网络出错：' + e.message; $('loginMsg').className='msg err'
  }
  $('loginBtn').disabled = false
}
$('pw').addEventListener('keydown', e => { if (e.key === 'Enter') $('loginBtn').click() })

$('logoutBtn').onclick = async () => { await fetch('/api/logout', { method:'POST' }); showLogin() }

function resetForm() {
  $('editId').value = ''
  $('formTitle').textContent = '写新文章'
  $('saveBtn').textContent = '发布文章'
  $('title').value = ''
  $('summary').value = ''
  setCover('')
  setBody('')
  $('category').value = 'notes'
  $('pubdate').value = ''
  $('saveMsg').textContent = ''
}
$('resetBtn').onclick = resetForm

$('saveBtn').onclick = async () => {
  const title = $('title').value.trim()
  const content = getBody().trim()
  if (!title)  { $('saveMsg').textContent = '标题不能为空'; $('saveMsg').className='msg err'; return }
  if (!content){ $('saveMsg').textContent = '正文不能为空'; $('saveMsg').className='msg err'; return }

  const id = $('editId').value
  $('saveBtn').disabled = true
  $('saveMsg').textContent = '保存中…'
  $('saveMsg').className = 'msg'
  try {
    const body = {
      title, content,
      category: $('category').value,
      summary: $('summary').value.trim(),
      cover: $('cover').value.trim(),
      date: $('pubdate').value || ''
    }
    const d = await api(id ? '/api/posts/' + id : '/api/posts', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(body)
    })
    if (d.error) throw new Error(d.error)
    // 先清表单，再写提示 —— resetForm() 会把 saveMsg 清空，顺序反了就看不到成功反馈
    resetForm()
    $('saveMsg').textContent = id ? '已更新 ✓' : '发布成功，刷新前台就能看到 ✓'
    $('saveMsg').className = 'msg ok'
    load()
  } catch (e) {
    $('saveMsg').textContent = '失败：' + e.message
    $('saveMsg').className = 'msg err'
  }
  $('saveBtn').disabled = false
}

$('catTabs').onclick = (e) => {
  const b = e.target.closest('button[data-cat]')
  if (!b) return
  filter = b.dataset.cat
  ;[...$('catTabs').children].forEach(x => x.classList.toggle('on', x === b))
  load()
}

// ---- 草稿：存到 R2，随时可以回来接着写 ----
function pad2(n) { return String(n).padStart(2, '0') }
function fmtTime(ts) {
  var d = new Date(ts)
  if (isNaN(d)) return ''
  return d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate()) +
    ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
}

$('saveDraftBtn').onclick = async function () {
  var btn = $('saveDraftBtn')
  btn.disabled = true
  $('saveMsg').textContent = '保存草稿中…'
  $('saveMsg').className = 'msg'
  try {
    var d = await api('/api/admin/drafts', {
      method: 'POST',
      body: JSON.stringify({
        title: $('title').value.trim(),
        category: $('category').value,
        summary: $('summary').value.trim(),
        cover: $('cover').value.trim(),
        date: $('pubdate').value || '',
        content: getBody(),
        editId: $('editId').value || ''
      })
    })
    if (d.error) throw new Error(d.error)
    $('saveMsg').textContent = '草稿已保存 ✓ 点「编辑草稿」可继续'
    $('saveMsg').className = 'msg ok'
  } catch (e) {
    $('saveMsg').textContent = '保存草稿失败：' + e.message
    $('saveMsg').className = 'msg err'
  }
  btn.disabled = false
}

function openDraftPicker() {
  $('draftModal').classList.add('on')
  loadDraftList()
}
function closeDraftPicker() { $('draftModal').classList.remove('on') }

$('draftBtn').onclick = openDraftPicker
$('draftClose').onclick = closeDraftPicker
$('draftModal').onclick = function (e) {
  if (e.target === $('draftModal')) closeDraftPicker()
}

async function loadDraftList() {
  $('draftList').innerHTML = '<div class="empty">加载中…</div>'
  try {
    var d = await api('/api/admin/drafts')
    if (d.error) throw new Error(d.error)
    var list = d.drafts || []
    if (!list.length) {
      $('draftList').innerHTML = '<div class="empty">还没有草稿</div>'
      return
    }
    $('draftList').innerHTML = list.map(function (x) {
      return '<div class="draft-item" data-id="' + esc(x.id) + '">' +
        '<div><div class="t">' + esc(x.title) + '</div>' +
        '<div class="m">' + fmtTime(x.updated_at) + ' · ' + esc(CAT[x.category] || x.category) + '</div></div>' +
        '<button type="button" class="btn mini danger" data-del="' + esc(x.id) + '">删除</button>' +
      '</div>'
    }).join('')
  } catch (e) {
    $('draftList').innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>'
  }
}

$('draftList').onclick = function (e) {
  var del = e.target.closest('[data-del]')
  if (del) {
    e.stopPropagation()
    deleteDraft(del.getAttribute('data-del'))
    return
  }
  var item = e.target.closest('.draft-item')
  if (item) loadDraft(item.getAttribute('data-id'))
}

// 草稿 id 本身是 drafts/xxx.json，按路径段编码，别把斜杠也编掉
function draftPath(id) {
  return '/api/admin/drafts/' + String(id).split('/').map(encodeURIComponent).join('/')
}

async function loadDraft(id) {
  try {
    var d = await api(draftPath(id))
    if (d.error) throw new Error(d.error)
    var p = d.draft || {}
    $('title').value = p.title || ''
    $('category').value = p.category || 'notes'
    $('summary').value = p.summary || ''
    setCover(p.cover || '')
    setBody(p.content || '')
    $('pubdate').value = p.date || ''
    $('editId').value = p.editId || ''
    $('formTitle').textContent = p.editId ? '编辑（草稿）：' + (p.title || '') : '写新文章（草稿）'
    $('saveBtn').textContent = p.editId ? '保存修改' : '发布文章'
    $('saveMsg').textContent = '已载入草稿，修改后可发布或再存草稿'
    $('saveMsg').className = 'msg ok'
    closeDraftPicker()
    if (typeof window !== 'undefined' && window.scrollTo) {
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }
  } catch (e) {
    alert('载入草稿失败：' + e.message)
  }
}

async function deleteDraft(id) {
  if (!confirm('删除这份草稿？')) return
  try {
    await api(draftPath(id), { method: 'DELETE' })
    loadDraftList()
  } catch (e) {
    alert('删除失败：' + e.message)
  }
}

// ---- 顶部加载进度条 ----
var progressEl = $('progress')
var progressFill = progressEl.querySelector('i')
var progressAt = 0
function progressStart() {
  progressAt = Date.now()
  progressEl.classList.add('on')
  progressFill.style.transition = 'none'
  progressFill.style.width = '0'
  void progressFill.offsetWidth
  progressFill.style.transition = 'width .3s ease'
  progressFill.style.width = '72%'
}
function progressDone() {
  // 文章少时请求很快，让进度条至少走 320ms，不然一闪就没
  var wait = Math.max(0, 320 - (Date.now() - progressAt))
  setTimeout(function () {
    progressFill.style.width = '100%'
    setTimeout(function () {
      progressEl.classList.remove('on')
      setTimeout(function () {
        progressFill.style.transition = 'none'
        progressFill.style.width = '0'
      }, 260)
    }, 220)
  }, wait)
}

// ---- 关键词搜索：输入停顿 280ms 再查，回车立即查 ----
var searchTimer = null
$('searchInput').addEventListener('input', function () {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(load, 280)
})
$('searchInput').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') { clearTimeout(searchTimer); load() }
})
$('searchClear').onclick = function () {
  $('searchInput').value = ''
  load()
}

async function load() {
  progressStart()
  $('list').innerHTML = '<div class="empty">加载中…</div>'

  var q = $('searchInput').value.trim()
  var params = []
  if (filter) params.push('category=' + encodeURIComponent(filter))
  if (q) params.push('q=' + encodeURIComponent(q))
  var url = '/api/posts' + (params.length ? '?' + params.join('&') : '')

  // 登录过期时 api() 会抛错，这里接住，别让未捕获异常刷 console
  let d
  try {
    d = await api(url)
  } catch (e) {
    $('list').innerHTML = '<div class="empty">请先登录</div>'
    progressDone()
    return
  }
  const posts = d.posts || []
  if (!posts.length) {
    $('list').innerHTML = '<div class="empty">' +
      (q ? '没有找到包含「' + esc(q) + '」的文章' : '还没有文章，上面写一篇试试') + '</div>'
    progressDone()
    return
  }
  // 先把每篇文章存进CACHE，onclick 里只传 id。
  // 直接把标题拼进 onclick 会在标题含引号时把 JS 打断。
  const CACHE = {}
  const rows = posts.map(p => {
    CACHE[p.id] = { id:p.id, title:p.title, category:p.category,
                    summary:p.summary, cover:p.cover, content:p.content }
    return \`
    <div class="list-item">
      <div>
        <div class="t">\${esc(p.title)}<span class="tag">\${esc(CAT[p.category] || p.category)}</span></div>
        <div class="m">\${esc(p.created_date)} · /post/\${esc(p.slug)}</div>
      </div>
      <div style="display:flex;gap:8px;flex-shrink:0">
        <button class="btn mini" style="background:#fff;color:var(--blue);border:1px solid var(--line)"
                onclick="edit(\${p.id})">编辑</button>
        <button class="btn mini danger" onclick="del(\${p.id})">删除</button>
      </div>
    </div>\`
  }).join('')
  CACHE_IDS = CACHE
  $('list').innerHTML = rows
  progressDone()
}

function edit(id) {
  const p = CACHE_IDS[id]
  if (!p) { alert('列表已刷新，请重新点一次'); return }
  $('editId').value = p.id
  $('formTitle').textContent = '编辑：' + p.title
  $('saveBtn').textContent = '保存修改'
  $('title').value = p.title
  $('category').value = p.category
  $('summary').value = p.summary
  setCover(p.cover || '')
  setBody(p.content)
  $('pubdate').value = ''
  $('saveMsg').textContent = ''
  window.scrollTo({ top:0, behavior:'smooth' })
}

async function del(id) {
  const p = CACHE_IDS[id]
  const name = p ? p.title : '这篇文章'
  if (!confirm('确定删除「' + name + '」？删了就找不回来了。')) return
  const d = await api('/api/posts/' + id, { method:'DELETE' })
  if (d.error) alert(d.error)
  load()
}

// 把网站上原有的静态文章一次性导入数据库，之后就能在上面编辑
$('importBtn').onclick = async function () {
  if (!confirm('把网站上原有的文章导入后台？已导入过的会保留你的正文修改，只清掉自动带入的封面。')) return
  var btn = $('importBtn')
  btn.disabled = true
  $('importMsg').textContent = '导入中…'
  $('importMsg').className = 'msg'
  try {
    var d = await api('/api/admin/import', { method:'POST', body:'{}' })
    if (d.error) throw new Error(d.error)
    $('importMsg').textContent = '完成：新增 ' + d.inserted + ' 篇，跳过 ' + d.skipped + ' 篇'
    $('importMsg').className = 'msg ok'
    load()
  } catch (e) {
    $('importMsg').textContent = '导入失败：' + e.message
    $('importMsg').className = 'msg err'
  }
  btn.disabled = false
}

// ---- 留言板管理 ----
function msgAdminSay(text, cls) {
  $('msgAdminMsg').textContent = text || ''
  $('msgAdminMsg').className = 'msg' + (cls ? ' ' + cls : '')
}
async function loadAdminMessages() {
  $('msgAdminList').innerHTML = '<div class="empty">加载中…</div>'
  try {
    var d = await api('/api/public/messages')
    if (!Array.isArray(d.messages)) throw new Error(d.error || '读取失败')
    var msgs = d.messages
    if (!msgs.length) { $('msgAdminList').innerHTML = '<div class="empty">还没有留言</div>'; return }
    var html = msgs.map(function (m) {
      var cmts = Array.isArray(m.comments) ? m.comments : []
      var badge = m.reply
        ? '<span class="badge yes">已回复</span>'
        : '<span class="badge no">未回复</span>'
      var cmtHtml = cmts.map(function (cm) {
        return '<div class="text" style="padding-left:12px;border-left:3px solid ' +
          (cm.is_owner ? 'var(--green)' : 'var(--line)') + ';font-size:13px">' +
          '<strong style="color:var(--blue)">' + esc(cm.name) + '</strong>' +
          (cm.is_owner ? ' <span style="color:var(--green);font-size:12px">站长</span>' : '') +
          ' <span style="color:var(--muted);font-size:12px">' + fmtTime(cm.created_at) + '</span><br>' +
          esc(cm.content) +
          ' <button type="button" class="btn mini danger" data-act="delcmt" data-cmtid="' +
          esc(cm.id) + '" style="padding:2px 8px;font-size:11px">删评论</button></div>'
      }).join('')
      return '<div class="msg-item" data-id="' + esc(m.id) + '">' +
        '<div class="head"><span class="n">' + esc(m.name) + '</span>' +
        '<span class="t">' + fmtTime(m.created_at) + '</span>' + badge + '</div>' +
        '<div class="text">' + esc(m.content) + '</div>' +
        (cmtHtml ? '<div style="display:grid;gap:8px;margin:6px 0 10px">' + cmtHtml + '</div>' : '') +
        '<div class="reply-box">' +
          '<textarea data-reply placeholder="以站长身份回复（追加到评论区）"></textarea>' +
          '<div class="acts">' +
            '<button type="button" class="btn mini" data-act="reply">发表回复</button>' +
            '<button type="button" class="btn mini danger" data-act="del">删除留言</button>' +
          '</div>' +
        '</div>' +
      '</div>'
    }).join('')
    $('msgAdminList').innerHTML = html
  } catch (e) {
    $('msgAdminList').innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>'
  }
}
$('msgRefreshBtn').onclick = function () { msgAdminSay(''); loadAdminMessages() }
$('msgAdminList').onclick = async function (e) {
  var btn = e.target.closest('[data-act]')
  if (!btn) return
  var item = btn.closest('.msg-item')
  var id = item.getAttribute('data-id')
  var act = btn.getAttribute('data-act')
  if (act === 'delcmt') {
    var cid = btn.getAttribute('data-cmtid')
    if (!confirm('删除这条评论？')) return
    try {
      var dc = await api('/api/admin/comments/' + cid, { method: 'DELETE' })
      if (dc.error) throw new Error(dc.error)
      msgAdminSay('评论已删除', 'ok'); loadAdminMessages()
    } catch (err) { msgAdminSay('删除评论失败：' + err.message, 'err') }
    return
  }
  if (act === 'del') {
    if (!confirm('删除这条留言？删了就找不回来了。')) return
    try {
      var d = await api('/api/admin/messages/' + id, { method: 'DELETE' })
      if (d.error) throw new Error(d.error)
      msgAdminSay('已删除', 'ok'); loadAdminMessages()
    } catch (err) { msgAdminSay('删除失败：' + err.message, 'err') }
    return
  }
  if (act === 'reply') {
    var reply = item.querySelector('[data-reply]').value.trim()
    if (!reply) { msgAdminSay('回复内容不能为空', 'err'); return }
    btn.disabled = true
    try {
      var d2 = await api('/api/admin/messages/' + id + '/reply', {
        method: 'PUT', body: JSON.stringify({ reply: reply })
      })
      if (d2.error) throw new Error(d2.error)
      msgAdminSay('回复已发表', 'ok'); loadAdminMessages()
    } catch (err) { msgAdminSay('发表失败：' + err.message, 'err'); btn.disabled = false }
  }
}

// ---- 文章评论管理 ----
function pcAdminSay(text, cls) {
  $('pcAdminMsg').textContent = text || ''
  $('pcAdminMsg').className = 'msg' + (cls ? ' ' + cls : '')
}
async function loadPostComments() {
  try {
    var d = await api('/api/admin/post-comments')
    if (!Array.isArray(d.comments)) throw new Error(d.error || '读取失败')
    var box = $('pcAdminList')
    if (!d.comments.length) { box.innerHTML = '<div class="empty">还没有文章评论</div>'; return }
    box.textContent = ''
    d.comments.forEach(function (m) {
      var item = document.createElement('div')
      item.className = 'msg-item'
      var head = document.createElement('div'); head.className = 'head'
      var n = document.createElement('span'); n.className = 'n'; n.textContent = m.name
      var badge = document.createElement('span'); badge.className = 'badge ' + (m.is_owner ? 'yes' : 'no')
      badge.textContent = m.is_owner ? '站长' : (m.parent_id ? '回复' : '评论')
      var art = document.createElement('span'); art.className = 't'; art.textContent = m.post_title || m.slug
      var t = document.createElement('span'); t.className = 't'; t.textContent = fmtTime(m.created_at)
      head.appendChild(n); head.appendChild(badge); head.appendChild(art); head.appendChild(t)
      var text = document.createElement('div'); text.className = 'text'; text.textContent = m.content
      var del = document.createElement('button'); del.type = 'button'; del.className = 'btn mini'
      del.style.cssText = 'background:#fff;color:var(--red);border:1px solid var(--line)'
      del.textContent = '删除'
      del.onclick = async function () {
        if (!confirm('确定删除这条评论？')) return
        del.disabled = true
        try {
          var res = await api('/api/admin/post-comments/' + m.id, { method: 'DELETE' })
          if (res.error) throw new Error(res.error)
          pcAdminSay('已删除', 'ok'); loadPostComments()
        } catch (e) { pcAdminSay('删除失败：' + e.message, 'err'); del.disabled = false }
      }
      item.appendChild(head); item.appendChild(text); item.appendChild(del)
      box.appendChild(item)
    })
  } catch (e) {
    $('pcAdminList').innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>'
  }
}
$('pcAdminRefresh').onclick = function () { pcAdminSay(''); loadPostComments() }

// ---- 模块顺序 ----
var NAV_ORDER = []
var NAV_MODULES = []
function navOrderSay(text, cls) {
  $('navOrderMsg').textContent = text || ''
  $('navOrderMsg').className = 'msg' + (cls ? ' ' + cls : '')
}
function renderNavOrder() {
  var box = $('navOrderList')
  box.textContent = ''
  NAV_ORDER.forEach(function (id, i) {
    var meta = NAV_MODULES.find(function (m) { return m.id === id }) || { label: id, href: '' }
    var row = document.createElement('div')
    row.className = 'nav-order-row'
    var h = document.createElement('span'); h.className = 'h'; h.textContent = String(i + 1)
    var name = document.createElement('span'); name.className = 'name'; name.textContent = meta.label
    var path = document.createElement('span'); path.className = 'path'; path.textContent = meta.href
    var mv = document.createElement('span'); mv.className = 'mv'
    var up = document.createElement('button'); up.type = 'button'; up.textContent = '↑'; up.title = '上移'
    var down = document.createElement('button'); down.type = 'button'; down.textContent = '↓'; down.title = '下移'
    up.disabled = i === 0
    down.disabled = i === NAV_ORDER.length - 1
    up.onclick = function () { swapNav(i, i - 1) }
    down.onclick = function () { swapNav(i, i + 1) }
    mv.appendChild(up); mv.appendChild(down)
    row.appendChild(h); row.appendChild(name); row.appendChild(path); row.appendChild(mv)
    box.appendChild(row)
  })
}
function swapNav(a, b) {
  var t = NAV_ORDER[a]; NAV_ORDER[a] = NAV_ORDER[b]; NAV_ORDER[b] = t
  navOrderSay('顺序已改动，记得点「保存顺序」')
  renderNavOrder()
}
async function loadNavOrder() {
  try {
    var d = await api('/api/admin/nav-order')
    if (d.error) throw new Error(d.error)
    NAV_ORDER = d.order || []
    NAV_MODULES = d.modules || []
    renderNavOrder()
  } catch (e) {
    $('navOrderList').innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>'
  }
}
$('navOrderSave').onclick = async function () {
  var btn = this
  btn.disabled = true
  navOrderSay('保存中…')
  try {
    var d = await api('/api/admin/nav-order', { method: 'PUT', body: JSON.stringify({ order: NAV_ORDER }) })
    if (d.error) throw new Error(d.error)
    navOrderSay('已保存，刷新网站即可看到新顺序', 'ok')
  } catch (e) { navOrderSay('保存失败：' + e.message, 'err') }
  btn.disabled = false
}
$('navOrderReset').onclick = function () {
  // 默认顺序由后台接口给出：六个模块按清单顺序，留言板在最后
  var ids = (NAV_MODULES || []).map(function (m) { return m.id })
  var gb = 'guestbook'
  ids = ids.filter(function (id) { return id !== gb }).concat(ids.indexOf(gb) >= 0 ? [gb] : [])
  NAV_ORDER = ids
  navOrderSay('已恢复默认顺序，记得点「保存顺序」')
  renderNavOrder()
}

// ---- 搜索引擎收录（IndexNow）----
$('indexnowBtn').onclick = async function () {
  var btn = this, msg = $('indexnowMsg')
  btn.disabled = true; msg.textContent = '提交中…'; msg.className = 'msg'
  try {
    var d = await api('/api/admin/indexnow', { method: 'POST' })
    if (d.error) throw new Error(d.error)
    msg.textContent = '已通知 Bing 抓取 ' + d.submitted + ' 个页面'
    msg.className = 'msg ok'
  } catch (e) {
    msg.textContent = '提交失败：' + e.message
    msg.className = 'msg err'
  }
  btn.disabled = false
}
$('indexnowCopy').onclick = async function () {
  var t = location.origin + '/sitemap.xml'
  try { await navigator.clipboard.writeText(t); $('indexnowMsg').textContent = '已复制：' + t }
  catch (e) { $('indexnowMsg').textContent = '请手动复制：' + t }
}

// 进页面先试探登录状态。
// showApp() 只负责显示界面，拉列表是另一件事 —— 这里必须显式 load()，
// 否则刷新后台会停在「加载中…」。
api('/api/me')
  .then(() => { showApp(); load(); loadAdminMessages(); loadNavOrder(); loadPostComments() })
  .catch(showLogin)
</script>
</body>
</html>`

/* ==========================================================================
   四、路由：后台
   ========================================================================== */

app.get('/admin', (c) => c.html(ADMIN_PAGE))

app.post('/api/login', async (c) => {
  let password = ''
  try { ({ password } = await c.req.json()) } catch {}
  if (!password || password !== c.env.ADMIN_PASSWORD) {
    return c.json({ error: '密码不对' }, 401)
  }
  const token = await makeToken(c.env.ADMIN_PASSWORD)
  // Secure 只在 https 下有效。本地 wrangler dev 走 http，
  // 硬加 Secure 会导致本地每次都要重新登录，所以按协议判断。
  const secure = (c.req.url || '').startsWith('https') ? '; Secure' : ''
  c.header(
    'Set-Cookie',
    `pn_token=${encodeURIComponent(token)}; Path=/; Max-Age=${7 * 24 * 3600}; HttpOnly; SameSite=Lax${secure}`
  )
  return c.json({ ok: true })
})

app.post('/api/logout', (c) => {
  const secure = (c.req.url || '').startsWith('https') ? '; Secure' : ''
  c.header('Set-Cookie', `pn_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`)
  return c.json({ ok: true })
})

app.get('/api/me', async (c) =>
  (await isAuthed(c)) ? c.json({ ok: true }) : c.json({ error: '未登录' }, 401)
)

/* ==========================================================================
   五、路由：文章数据
   ========================================================================== */

// 公开接口：前台页面调这个拿文章列表，不需要登录
app.get('/api/public/posts', async (c) => {
  // 后台改完要立刻能看到，不能吃缓存
  c.header('Cache-Control', 'no-store')
  await ensureSchema(c.env.DB)
  const cat = c.req.query('category')
  const q = (c.req.query('q') || '').trim()

  const where = []
  const args = []
  if (cat) { where.push('category=?'); args.push(cat) }
  if (q) {
    // 前台搜索同样覆盖标题、摘要、正文
    where.push('(title LIKE ? OR summary LIKE ? OR content LIKE ?)')
    const like = '%' + q + '%'
    args.push(like, like, like)
  }

  const sql = `SELECT slug,title,category,summary,cover,created_at FROM posts
               ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY created_at DESC LIMIT 200`
  const { results } = await c.env.DB.prepare(sql).bind(...args).all()
  return c.json({ posts: results })
})

app.get('/api/public/post/:slug', async (c) => {
  c.header('Cache-Control', 'no-store')
  const { results } = await c.env.DB.prepare('SELECT * FROM posts WHERE slug=?')
    .bind(c.req.param('slug')).all()
  if (!results.length) return c.json({ error: '文章不存在' }, 404)
  return c.json({ post: results[0] })
})

// 后台接口：需要登录
app.get('/api/posts', requireAuth, async (c) => {
  c.header('Cache-Control', 'no-store')
  await ensureSchema(c.env.DB)
  const cat = c.req.query('category')
  const q = (c.req.query('q') || '').trim()

  const where = []
  const args = []
  if (cat) { where.push('category=?'); args.push(cat) }
  if (q) {
    // 标题、摘要、正文都参与关键词匹配
    where.push('(title LIKE ? OR summary LIKE ? OR content LIKE ?)')
    const like = '%' + q + '%'
    args.push(like, like, like)
  }

  const sql = `SELECT id,slug,title,category,summary,cover,content,
                      datetime(created_at/1000,'unixepoch','+8 hours') AS created_date
               FROM posts ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY created_at DESC`
  const { results } = await c.env.DB.prepare(sql).bind(...args).all()
  return c.json({ posts: results })
})

app.post('/api/posts', requireAuth, async (c) => {
  await ensureSchema(c.env.DB)
  const b = await c.req.json().catch(() => ({}))
  const title = (b.title || '').trim()
  const content = (b.content || '').trim()
  if (!title || !content) return c.json({ error: '标题和正文不能为空' }, 400)

  const category = CATEGORIES[b.category] ? b.category : 'notes'
  // slug 冲突时自动加时间戳，绝不让用户卡在「保存失败」
  let slug = slugify(b.slug || title) || 'post-' + Date.now()
  const dup = await c.env.DB.prepare('SELECT id FROM posts WHERE slug=?').bind(slug).first()
  if (dup) slug = slug + '-' + String(Date.now()).slice(-6)

  // 用户指定了日期就用它，否则用当前时间
  let ts = Date.now()
  if (b.date && /^\d{4}-\d{2}-\d{2}$/.test(b.date)) {
    ts = new Date(b.date + 'T12:00:00+08:00').getTime()
  }

  try {
    await c.env.DB.prepare(
      `INSERT INTO posts (slug,title,category,summary,content,cover,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).bind(slug, title, category, (b.summary || '').trim(), content, (b.cover || '').trim() || null, ts, ts).run()
    return c.json({ ok: true, slug })
  } catch (e) {
    return c.json({ error: '保存失败：' + e.message }, 500)
  }
})

app.put('/api/posts/:id', requireAuth, async (c) => {
  await ensureSchema(c.env.DB)
  const b = await c.req.json().catch(() => ({}))
  const title = (b.title || '').trim()
  const content = (b.content || '').trim()
  if (!title || !content) return c.json({ error: '标题和正文不能为空' }, 400)

  const id = Number(c.req.param('id'))
  const category = CATEGORIES[b.category] ? b.category : 'notes'
  const newCover = (b.cover || '').trim() || null

  // 改动前先记下旧封面和旧正文，用来找出这次被移除的图片
  const old = await c.env.DB.prepare('SELECT cover, content FROM posts WHERE id=?').bind(id).first()

  try {
    const r = await c.env.DB.prepare(
      `UPDATE posts SET title=?, category=?, summary=?, content=?, cover=?, updated_at=?
       WHERE id=?`
    ).bind(title, category, (b.summary || '').trim(), content, newCover, Date.now(), id).run()
    if (!r.meta.changes) return c.json({ error: '找不到这篇文章' }, 404)

    // 换封面、或正文里删掉图片后，把不再被任何文章引用的文件从 R2 清掉
    if (old) {
      const before = extractMediaUrls((old.cover || '') + '\n' + (old.content || ''))
      const after = extractMediaUrls((newCover || '') + '\n' + content)
      for (const url of before) {
        if (after.indexOf(url) < 0) await deleteMediaIfUnused(c.env, url)
      }
    }

    return c.json({ ok: true })
  } catch (e) {
    return c.json({ error: '更新失败：' + e.message }, 500)
  }
})

app.delete('/api/posts/:id', requireAuth, async (c) => {
  const id = Number(c.req.param('id'))
  // 删文章前先记下它引用了哪些图片和 slug
  const old = await c.env.DB.prepare('SELECT cover, content, slug FROM posts WHERE id=?').bind(id).first()
  await c.env.DB.prepare('DELETE FROM posts WHERE id=?').bind(id).run()
  // 文章没了，它的评论也一起清理
  if (old && old.slug) await c.env.DB.prepare('DELETE FROM post_comments WHERE slug=?').bind(old.slug).run()

  // 文章没了，它独占的图片也一起删掉（还被别处引用则保留）
  if (old) {
    const urls = extractMediaUrls((old.cover || '') + '\n' + (old.content || ''))
    for (const url of urls) await deleteMediaIfUnused(c.env, url)
  }
  return c.json({ ok: true })
})

/**
 * 一次性导入：把网站上原有的静态文章（note-*.html）写进数据库。
 * 数据来自 src/import-data.js（由 scripts/build-import.cjs 生成）。
 * 可重复点：slug 已存在的直接跳过，不会产生重复文章。
 */
app.post('/api/admin/import', requireAuth, async (c) => {
  await ensureSchema(c.env.DB)
  let inserted = 0
  let skipped = 0
  const items = []
  for (const p of importedPosts) {
    const dup = await c.env.DB.prepare('SELECT id, cover FROM posts WHERE slug=?').bind(p.slug).first()
    if (dup) {
      const oldCover = dup.cover
      // 文章已存在：只同步封面。
      // 之前导入时把「正文第一张图」误设成了封面，现在导入数据里封面为空，
      // 这一步会把旧值清掉；标题和正文保持后台里改过的样子，不覆盖。
      await c.env.DB.prepare('UPDATE posts SET cover=? WHERE id=?')
        .bind(p.cover || null, dup.id).run()
      // 旧封面不再用了，直接从 R2 删掉
      if (oldCover && oldCover !== (p.cover || null)) {
        await deleteMediaIfUnused(c.env, oldCover)
      }
      skipped++
      items.push(p.slug + ':skipped')
      continue
    }
    try {
      await c.env.DB.prepare(
        `INSERT INTO posts (slug,title,category,summary,content,cover,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?)`
      ).bind(
        p.slug, p.title, p.category, p.summary || '', p.content || '',
        p.cover || null, p.created_at, Date.now()
      ).run()
      inserted++
      items.push(p.slug + ':inserted')
    } catch (e) {
      items.push(p.slug + ':error')
    }
  }
  return c.json({ ok: true, inserted, skipped, total: importedPosts.length, items })
})

/* ==========================================================================
   五·A、模块顺序
   --------------------------------------------------------------------------
   导航顺序存在 settings 表里。前台所有页面加载后读取顺序并重排导航，
   后台提供上移/下移界面。没有配置时用 NAV_DEFAULT。
   ========================================================================== */

async function getNavOrder(db) {
  await ensureSchema(db)
  const row = await db.prepare("SELECT value FROM settings WHERE key='nav_order'").first()
  let order
  try { order = row ? JSON.parse(row.value) : null } catch { order = null }
  if (!Array.isArray(order)) return NAV_DEFAULT
  const valid = NAV_MODULES.map((m) => m.id)
  const clean = order.filter((id, i) => valid.indexOf(id) >= 0 && order.indexOf(id) === i)
  // 配置里漏掉的模块补到末尾，保证六个模块一个不少
  return clean.concat(valid.filter((id) => clean.indexOf(id) < 0))
}

// 公开读取：前台重排导航用
app.get('/api/public/nav-order', async (c) => {
  c.header('Cache-Control', 'no-store')
  const order = await getNavOrder(c.env.DB)
  return c.json({ order, modules: NAV_MODULES.map((m) => ({ id: m.id, label: m.label, href: m.href, key: m.key })) })
})

// 后台读取（含完整模块清单，供排序界面渲染）
app.get('/api/admin/nav-order', requireAuth, async (c) => {
  const order = await getNavOrder(c.env.DB)
  return c.json({ order, modules: NAV_MODULES.map((m) => ({ id: m.id, label: m.label, href: m.href, key: m.key })) })
})

// 后台保存：只接受六个已知 id 的一个排列
app.put('/api/admin/nav-order', requireAuth, async (c) => {
  await ensureSchema(c.env.DB)
  const b = await c.req.json().catch(() => ({}))
  const order = Array.isArray(b.order) ? b.order : []
  const valid = NAV_MODULES.map((m) => m.id)
  if (order.length !== valid.length || order.some((id) => valid.indexOf(id) < 0) || new Set(order).size !== valid.length) {
    return c.json({ error: '顺序无效：必须包含全部六个模块且不重复' }, 400)
  }
  await c.env.DB.prepare("INSERT INTO settings (key,value) VALUES ('nav_order',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(JSON.stringify(order)).run()
  return c.json({ ok: true, order })
})

/* ==========================================================================
   五·B、留言板
   --------------------------------------------------------------------------
   访客无需登录即可留言，提交后立刻显示。前端用 textContent 渲染，
   这里存原文；限流靠 IP + 蜜罐字段，挡住最常见的灌水机器人。
   ========================================================================== */

// 公开读取：留言 + 各自的评论。只返回对外字段，ip / ua 绝不外泄
app.get('/api/public/messages', async (c) => {
  c.header('Cache-Control', 'no-store')
  await ensureSchema(c.env.DB)
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, content, created_at, reply, replied_at FROM messages ORDER BY created_at DESC, id DESC LIMIT 200'
  ).all()
  // 一次查完所有评论，按 message_id 分组，避免 N+1 查询
  const list = results.length
    ? (await c.env.DB.prepare(
        'SELECT id, message_id, name, content, is_owner, created_at FROM comments ORDER BY created_at ASC, id ASC LIMIT 2000'
      ).all()).results
    : []
  const byMsg = {}
  for (const cm of list) {
    if (!byMsg[cm.message_id]) byMsg[cm.message_id] = []
    byMsg[cm.message_id].push(cm)
  }
  const messages = results.map((m) => Object.assign({}, m, { comments: byMsg[m.id] || [] }))
  return c.json({ messages })
})

// 公开提交：限流 + 蜜罐 + 长度校验
app.post('/api/messages', async (c) => {
  await ensureSchema(c.env.DB)
  const b = await c.req.json().catch(() => ({}))

  // 蜜罐：真人看不到这个字段，填了就是机器人，假装成功让它闭嘴
  if (b.website && String(b.website).trim()) return c.json({ ok: true })

  const name = String(b.name || '').trim()
  const content = String(b.content || '').trim()
  if (!name || !content) return c.json({ error: '昵称和内容不能为空' }, 400)
  if (name.length > 20) return c.json({ error: '昵称不能超过 20 字' }, 400)
  if (content.length > 500) return c.json({ error: '留言不能超过 500 字' }, 400)

  // 线上有 Cloudflare 的 cf-connecting-ip；本地 wrangler dev 没有，
  // 用一个固定兜底值，让开发环境也能验证限流逻辑。
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'local-dev'
  const ua = String(c.req.header('user-agent') || '').slice(0, 200)

  // 同一 IP 10 秒内只能发一条（正常访客足够，机器人会被挡）
  if (ip) {
    const recent = await c.env.DB.prepare(
      'SELECT created_at FROM messages WHERE ip=? ORDER BY created_at DESC LIMIT 1'
    ).bind(ip).first()
    if (recent && Date.now() - recent.created_at < 10000) {
      return c.json({ error: '发得太快了，稍等几秒再试' }, 429)
    }
  }

  const now = Date.now()
  await c.env.DB.prepare(
    'INSERT INTO messages (name, content, ip, ua, created_at) VALUES (?,?,?,?,?)'
  ).bind(name, content, ip || null, ua || null, now).run()
  return c.json({ ok: true, id: now })
})

/** 提交评论的公共逻辑：蜜罐 / 长度 / 限流 / 入库。is_owner=1 表示站长回复 */
async function addComment(c, messageId, b, isOwner) {
  await ensureSchema(c.env.DB)
  // 留言必须存在
  const msg = await c.env.DB.prepare('SELECT id FROM messages WHERE id=?').bind(messageId).first()
  if (!msg) return { status: 404, data: { error: '留言不存在' } }

  if (!isOwner && b.website && String(b.website).trim()) return { status: 200, data: { ok: true } } // 蜜罐静默通过

  const name = String(b.name || (isOwner ? '站长' : '')).trim()
  const content = String(b.content || '').trim()
  if (!name || !content) return { status: 400, data: { error: '昵称和内容不能为空' } }
  if (name.length > 20) return { status: 400, data: { error: '昵称不能超过 20 字' } }
  if (content.length > 500) return { status: 400, data: { error: '评论不能超过 500 字' } }

  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'local-dev'
  const ua = String(c.req.header('user-agent') || '').slice(0, 200)
  if (!isOwner && ip) {
    // 评论独立限流（只查评论表）：访客刚留言就想追问是正常行为，不该被留言的时间挡住
    const lastCmt = await c.env.DB.prepare('SELECT created_at FROM comments WHERE ip=? ORDER BY created_at DESC LIMIT 1').bind(ip).first()
    if (lastCmt && Date.now() - lastCmt.created_at < 10000) {
      return { status: 429, data: { error: '发得太快了，稍等几秒再试' } }
    }
  }

  const now = Date.now()
  const r = await c.env.DB.prepare(
    'INSERT INTO comments (message_id, name, content, is_owner, ip, ua, created_at) VALUES (?,?,?,?,?,?,?)'
  ).bind(messageId, name, content, isOwner ? 1 : 0, isOwner ? null : ip, isOwner ? null : ua, now).run()
  // 同步留言的 latest reply 字段，兼容旧的红/绿状态判断
  if (isOwner) {
    await c.env.DB.prepare('UPDATE messages SET reply=?, replied_at=? WHERE id=?').bind(content, now, messageId).run()
  }
  return { status: 200, data: { ok: true, id: r.meta && r.meta.last_row_id, is_owner: !!isOwner } }
}

// 公开：访客在任意留言下追加评论，无需登录
app.post('/api/messages/:id/comments', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return c.json({ error: '无效留言' }, 400)
  const b = await c.req.json().catch(() => ({}))
  const out = await addComment(c, id, b, false)
  return c.json(out.data, out.status)
})

// 管理：站长回复（作为 is_owner=1 的评论追加，不再覆盖旧回复）
app.post('/api/admin/messages/:id/comments', requireAuth, async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return c.json({ error: '无效留言' }, 400)
  const b = await c.req.json().catch(() => ({}))
  const out = await addComment(c, id, b, true)
  return c.json(out.data, out.status)
})

// 兼容旧接口：PUT reply 改为追加一条站长评论；留空则清空所有站长评论（撤销回复）
app.put('/api/admin/messages/:id/reply', requireAuth, async (c) => {
  await ensureSchema(c.env.DB)
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return c.json({ error: '无效留言' }, 400)
  const b = await c.req.json().catch(() => ({}))
  const reply = String(b.reply || '').trim()
  if (reply.length > 1000) return c.json({ error: '回复不能超过 1000 字' }, 400)
  const msg = await c.env.DB.prepare('SELECT id FROM messages WHERE id=?').bind(id).first()
  if (!msg) return c.json({ error: '留言不存在' }, 404)
  if (reply) {
    const out = await addComment(c, id, { name: '站长', content: reply }, true)
    return c.json(out.data, out.status)
  }
  await c.env.DB.prepare('DELETE FROM comments WHERE message_id=? AND is_owner=1').bind(id).run()
  // reply 列是 NOT NULL，清空要写空字符串而不是 null
  await c.env.DB.prepare("UPDATE messages SET reply='', replied_at=NULL WHERE id=?").bind(id).run()
  return c.json({ ok: true, reply: '' })
})

// 管理接口：删除单条评论（访客或站长）
app.delete('/api/admin/comments/:id', requireAuth, async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return c.json({ error: '无效评论' }, 400)
  const old = await c.env.DB.prepare('SELECT message_id, is_owner FROM comments WHERE id=?').bind(id).first()
  if (!old) return c.json({ error: '评论不存在' }, 404)
  await c.env.DB.prepare('DELETE FROM comments WHERE id=?').bind(id).run()
  // 若删掉的是站长评论，重算留言的 reply 字段，保持红/绿状态准确
  if (old.is_owner === 1) {
    const last = await c.env.DB.prepare(
      'SELECT content, created_at FROM comments WHERE message_id=? AND is_owner=1 ORDER BY created_at DESC, id DESC LIMIT 1'
    ).bind(old.message_id).first()
    await c.env.DB.prepare('UPDATE messages SET reply=?, replied_at=? WHERE id=?')
      .bind(last ? last.content : '', last ? last.created_at : null, old.message_id).run()
  }
  return c.json({ ok: true })
})

// 管理接口：登录后删除留言（连同其下所有评论一起删）
app.delete('/api/admin/messages/:id', requireAuth, async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return c.json({ error: '无效留言' }, 400)
  const r = await c.env.DB.prepare('DELETE FROM messages WHERE id=?').bind(id).run()
  if (!r.meta.changes) return c.json({ error: '留言不存在' }, 404)
  await c.env.DB.prepare('DELETE FROM comments WHERE message_id=?').bind(id).run()
  return c.json({ ok: true })
})

/* ==========================================================================
   五·C、文章评论区
   --------------------------------------------------------------------------
   每篇文章按 slug 挂评论，任意访客可评论、可回复任意楼层（parent_id）。
   前台用 textContent 渲染，这里存原文；ip / ua 只用于限流，不对外返回。
   ========================================================================== */

// 公开读取：某篇文章的全部评论（按时间正序），只返回对外字段
app.get('/api/public/post-comments/:slug', async (c) => {
  c.header('Cache-Control', 'no-store')
  await ensureSchema(c.env.DB)
  const slug = String(c.req.param('slug') || '').slice(0, 200)
  const { results } = await c.env.DB.prepare(
    'SELECT id, slug, parent_id, reply_to, name, content, is_owner, created_at FROM post_comments WHERE slug=? ORDER BY created_at ASC, id ASC LIMIT 1000'
  ).bind(slug).all()
  return c.json({ comments: results })
})

/** 提交文章评论的公共逻辑：蜜罐 / 长度 / 限流 / 入库 */
async function addPostComment(c, b, isOwner) {
  await ensureSchema(c.env.DB)
  const slug = String(b.slug || '').trim().slice(0, 200)
  // 站长回复也要有文章归属，防止孤立数据
  if (!slug) return { status: 400, data: { error: '缺少文章标识' } }
  const post = await c.env.DB.prepare('SELECT slug FROM posts WHERE slug=?').bind(slug).first()
  if (!post) return { status: 404, data: { error: '文章不存在' } }

  if (!isOwner && b.website && String(b.website).trim()) return { status: 200, data: { ok: true } } // 蜜罐静默通过

  const name = String(b.name || (isOwner ? '站长' : '')).trim()
  const content = String(b.content || '').trim()
  let parentId = Number(b.parent_id || 0)
  if (!Number.isInteger(parentId) || parentId < 0) parentId = 0
  // 被回复的那条必须存在且属于同一篇文章，否则打平为顶层评论
  let replyTo = ''
  if (parentId) {
    const parent = await c.env.DB.prepare('SELECT name, slug FROM post_comments WHERE id=?').bind(parentId).first()
    if (!parent || parent.slug !== slug) { parentId = 0 }
    else { replyTo = String(parent.name || '').slice(0, 20) }
  }
  if (!name || !content) return { status: 400, data: { error: '昵称和内容不能为空' } }
  if (name.length > 20) return { status: 400, data: { error: '昵称不能超过 20 字' } }
  if (content.length > 500) return { status: 400, data: { error: '评论不能超过 500 字' } }

  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'local-dev'
  const ua = String(c.req.header('user-agent') || '').slice(0, 200)
  if (!isOwner && ip) {
    const last = await c.env.DB.prepare('SELECT created_at FROM post_comments WHERE ip=? ORDER BY created_at DESC LIMIT 1').bind(ip).first()
    if (last && Date.now() - last.created_at < 10000) {
      return { status: 429, data: { error: '发得太快了，稍等几秒再试' } }
    }
  }

  const now = Date.now()
  const r = await c.env.DB.prepare(
    'INSERT INTO post_comments (slug, parent_id, reply_to, name, content, is_owner, ip, ua, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(slug, parentId, replyTo, name, content, isOwner ? 1 : 0, isOwner ? null : ip, isOwner ? null : ua, now).run()
  return { status: 200, data: { ok: true, id: r.meta && r.meta.last_row_id, parent_id: parentId } }
}

// 公开：访客评论 / 回复任意楼层，无需登录
app.post('/api/post-comments', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const out = await addPostComment(c, b, false)
  return c.json(out.data, out.status)
})

// 管理：站长回复（作为 is_owner=1 的评论追加）
app.post('/api/admin/post-comments', requireAuth, async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const out = await addPostComment(c, b, true)
  return c.json(out.data, out.status)
})

// 管理接口：删除一条文章评论；其下回复的 parent_id 上移一层，避免断链
app.delete('/api/admin/post-comments/:id', requireAuth, async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return c.json({ error: '无效评论' }, 400)
  const old = await c.env.DB.prepare('SELECT id, parent_id FROM post_comments WHERE id=?').bind(id).first()
  if (!old) return c.json({ error: '评论不存在' }, 404)
  await c.env.DB.prepare('UPDATE post_comments SET parent_id=? WHERE parent_id=?').bind(old.parent_id, id).run()
  await c.env.DB.prepare('DELETE FROM post_comments WHERE id=?').bind(id).run()
  return c.json({ ok: true })
})

// 管理接口：读取全站文章评论（供后台统一管理）
app.get('/api/admin/post-comments', requireAuth, async (c) => {
  await ensureSchema(c.env.DB)
  const { results } = await c.env.DB.prepare(
    'SELECT pc.id, pc.slug, pc.parent_id, pc.reply_to, pc.name, pc.content, pc.is_owner, pc.created_at, p.title AS post_title FROM post_comments pc LEFT JOIN posts p ON p.slug=pc.slug ORDER BY pc.created_at DESC, pc.id DESC LIMIT 1000'
  ).all()
  return c.json({ comments: results })
})

/* ==========================================================================
   五·C、搜索引擎收录：sitemap.xml / robots.txt / IndexNow
   --------------------------------------------------------------------------
   sitemap 汇总全部静态页 + D1 里的文章；规范地址用无 .html 后缀的形式
   （线上 Cloudflare 会把 .html 307 规范化成无后缀）。
   IndexNow 让 Bing 主动来抓，不必等它自己慢慢发现。
   ========================================================================== */

const SITE_ORIGIN = 'https://stephenlinsgh.eu.cc'
// IndexNow 密钥：静态目录里的 <key>.txt 内容必须与它一致，Bing 会来校验
const INDEXNOW_KEY = 'e7b4c1d92f6a4853b0c7d5e1a9f26834'

// 静态页规范路径：首页 + 五个栏目 + 两个独立文章页
const STATIC_PAGES = [
  '/', '/sports', '/notes', '/visit', '/guestbook', '/about',
  '/note-plane-spotting', '/note-shanghai-satellite'
]
// 这两个 slug 有独立静态页，sitemap 里不重复列 /post/
const STATIC_ARTICLE_SLUGS = new Set(['note-plane-spotting', 'note-shanghai-satellite'])

/** 汇总站点全部可收录 URL（sitemap 和 IndexNow 共用） */
async function collectSiteUrls(db) {
  await ensureSchema(db)
  const out = STATIC_PAGES.map((p) => ({ loc: SITE_ORIGIN + p }))
  const { results } = await db.prepare('SELECT slug,updated_at FROM posts ORDER BY updated_at DESC').all()
  for (const p of results || []) {
    if (!p.slug || STATIC_ARTICLE_SLUGS.has(p.slug)) continue
    out.push({
      loc: SITE_ORIGIN + '/post/' + encodeURIComponent(p.slug),
      lastmod: new Date(p.updated_at).toISOString().slice(0, 10)
    })
  }
  return out
}

app.get('/sitemap.xml', async (c) => {
  c.header('Cache-Control', 'public, max-age=3600')
  c.header('Content-Type', 'application/xml; charset=utf-8')
  const urls = await collectSiteUrls(c.env.DB)
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => '  <url><loc>' + esc(u.loc) + '</loc>' +
      (u.lastmod ? '<lastmod>' + u.lastmod + '</lastmod>' : '') + '</url>').join('\n') +
    '\n</urlset>\n'
  return c.body(body)
})

app.get('/robots.txt', (c) => {
  c.header('Cache-Control', 'public, max-age=86400')
  c.header('Content-Type', 'text/plain; charset=utf-8')
  return c.body([
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /api/',
    // 三张 GB 级原图别让爬虫拖走，正文配图仍在 /img/ 下可正常抓
    'Disallow: /img/originals/',
    '',
    'Sitemap: ' + SITE_ORIGIN + '/sitemap.xml',
    ''
  ].join('\n'))
})

// 后台：把 sitemap 里的 URL 一次性推送给 Bing（IndexNow 协议）
app.post('/api/admin/indexnow', requireAuth, async (c) => {
  const urlList = (await collectSiteUrls(c.env.DB)).map((u) => u.loc)
  const payload = {
    host: 'stephenlinsgh.eu.cc',
    key: INDEXNOW_KEY,
    keyLocation: SITE_ORIGIN + '/' + INDEXNOW_KEY + '.txt',
    urlList
  }
  try {
    const r = await fetch('https://www.bing.com/indexnow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload)
    })
    const txt = (await r.text()).slice(0, 200)
    if (!r.ok) return c.json({ error: 'Bing 返回 ' + r.status + '：' + txt }, 502)
    return c.json({ ok: true, submitted: urlList.length })
  } catch (e) {
    return c.json({ error: '提交失败：' + e.message }, 502)
  }
})

/* ==========================================================================
   六、路由：文章详情页 /post/:slug
   --------------------------------------------------------------------------
   前台文章页由 Worker 现拼 HTML，标题和正文都做了转义，
   因此数据库里存 Markdown 源码也不会被注入。
   ========================================================================== */

app.get('/post/:slug', async (c) => {
  // 文章页随时可能被编辑，别让浏览器留旧版本
  c.header('Cache-Control', 'no-store')
  const { results } = await c.env.DB.prepare('SELECT * FROM posts WHERE slug=?')
    .bind(c.req.param('slug')).all()
  if (!results.length) {
    return c.html('<!doctype html><meta charset="utf-8"><title>未找到</title>' +
      '<body style="font-family:sans-serif;padding:60px;text-align:center">' +
      '<h1>这篇文章不存在</h1><p><a href="/">← 回到首页</a></p></body>', 404)
  }
  const p = results[0]
  const date = new Date(p.created_at).toLocaleDateString('zh-CN')
  const cat = CATEGORIES[p.category] || '笔记'

  return c.html(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)} · 个人笔记</title>
<meta name="description" content="${esc(p.summary || p.title)}">
<link rel="canonical" href="${SITE_ORIGIN}/post/${encodeURIComponent(p.slug)}">
<meta property="og:type" content="article">
<meta property="og:title" content="${esc(p.title)} · 个人笔记">
<meta property="og:description" content="${esc(p.summary || p.title)}">
<meta property="og:url" content="${SITE_ORIGIN}/post/${encodeURIComponent(p.slug)}">
<meta property="og:site_name" content="个人笔记">
<meta name="twitter:card" content="summary">
<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: p.title,
    description: p.summary || p.title,
    datePublished: new Date(p.created_at).toISOString(),
    dateModified: new Date(p.updated_at).toISOString(),
    mainEntityOfPage: SITE_ORIGIN + '/post/' + encodeURIComponent(p.slug),
    author: { '@type': 'Person', name: 'Stephenlin' }
  }).replace(/</g, '\\u003c')}</script>
<link rel="stylesheet" href="/assets/style.css">
<script>(function(){var t=null;try{t=localStorage.getItem('pn-theme')}catch(e){}if(t!=='dark'&&t!=='light'){t=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}document.documentElement.setAttribute('data-theme',t)})();</script>
<style>
  .post{max-width:760px;margin:0 auto;padding:44px 20px 80px}
  .post h1{font-size:32px;line-height:1.35;color:var(--blue);margin-bottom:14px;font-weight:700}
  .post .meta{color:var(--muted);font-size:14px;margin-bottom:34px;
       padding-bottom:22px;border-bottom:1px solid var(--line)}
  .post .body{font-size:17px;line-height:1.9;color:var(--ink)}
  .post .body h2{font-size:23px;margin:38px 0 14px;color:var(--blue-deep)}
  .post .body h3{font-size:19px;margin:30px 0 12px}
  .post .body p{margin:16px 0}
  .post .body ul,.post .body ol{padding-left:26px;margin:16px 0}
  .post .body li{margin:7px 0}
  .post .body img{border-radius:var(--radius);margin:22px 0}
  .post .body code{background:var(--sky-soft);border:1px solid var(--line);
       border-radius:5px;padding:1px 6px;font-size:.9em;
       font-family:ui-monospace,Menlo,Consolas,monospace}
  .post .body pre{background:#0f172a;color:#e2e8f0;border-radius:12px;
       padding:18px 20px;overflow-x:auto;margin:20px 0}
  .post .body pre code{background:none;border:none;color:inherit;padding:0}
  .post .body blockquote{border-left:4px solid var(--sky);background:var(--sky-soft);
       padding:14px 20px;margin:20px 0;border-radius:0 8px 8px 0;color:var(--muted)}
  .post .body table{width:100%;border-collapse:collapse;margin:22px 0;font-size:15px}
  .post .body th,.post .body td{border:1px solid var(--line);padding:10px 13px;text-align:left}
  .post .body th{background:var(--sky-soft);font-weight:600}
  .post .body hr{border:none;border-top:1px solid var(--line);margin:36px 0}
  [data-theme="dark"] .post .body pre{background:#0a1220;border:1px solid var(--line)}
  .post .back{display:inline-block;margin-top:46px;color:var(--blue);text-decoration:none}
  .post .body .vid{position:relative;width:100%;aspect-ratio:16/9;margin:22px 0;background:#000}
  .post .body .vid iframe,.post .body .vid video{position:absolute;inset:0;width:100%;height:100%;border:0;border-radius:var(--radius)}
  /* 附件下载卡片 */
  .post .body a.attach{display:inline-flex;align-items:center;gap:9px;background:var(--sky-soft);
       border:1px solid var(--line);border-radius:10px;padding:11px 17px;margin:14px 0;
       color:var(--blue);text-decoration:none;font-size:15px;font-weight:500;
       transition:border-color .15s,transform .15s}
  .post .body a.attach::before{content:'📎';font-size:16px}
  .post .body a.attach:hover{border-color:var(--blue);text-decoration:none;transform:translateY(-1px)}
  /* 评论区 */
  .cmt{margin-top:56px;padding-top:30px;border-top:2px solid var(--line)}
  .cmt h2{font-size:21px;color:var(--blue-deep);margin-bottom:4px}
  .cmt .tip{color:var(--muted);font-size:13px;margin-bottom:20px}
  .cmt-form{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:18px;margin-bottom:26px}
  .cmt-form label{display:block;font-size:13px;color:var(--muted);margin:0 0 6px}
  .cmt-form input,.cmt-form textarea{width:100%;border:1px solid var(--line);border-radius:9px;
       background:var(--surface);color:var(--ink);padding:10px 13px;font-size:15px;font-family:inherit;line-height:1.6}
  .cmt-form input:focus,.cmt-form textarea:focus{outline:2px solid var(--sky);border-color:var(--blue)}
  .cmt-form textarea{min-height:88px;resize:vertical;margin-top:12px}
  .cmt-form .row{display:flex;align-items:center;gap:14px;margin-top:14px;flex-wrap:wrap}
  .cmt-form button{background:var(--blue-fill);color:#fff;border:none;border-radius:9px;
       padding:9px 20px;font-size:14px;font-family:inherit;font-weight:600;cursor:pointer}
  .cmt-form button:hover{background:var(--blue-fill-hover)}
  .cmt-form button:disabled{opacity:.55;cursor:not-allowed}
  .cmt-msg{font-size:13px;color:var(--muted)}
  .cmt-msg.ok{color:var(--accent)}
  .cmt-msg.err{color:#c0392b}
  .cmt-hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
  .cmt-list{display:grid;gap:14px}
  .cmt-item{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:16px 18px}
  .cmt-item.owner{background:var(--sky-soft);border-left:3px solid var(--accent)}
  .cmt-item .head{display:flex;align-items:center;gap:9px;margin-bottom:8px}
  .cmt-avatar{width:30px;height:30px;flex:0 0 auto;border-radius:50%;background:var(--sky);
       color:var(--blue);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px}
  .cmt-item .n{font-weight:600;color:var(--blue-deep);font-size:14px}
  .cmt-item .owner-tag{font-size:11px;color:var(--accent);border:1px solid var(--accent);border-radius:999px;padding:0 7px}
  .cmt-item .t{color:var(--muted);font-size:12px;margin-left:auto}
  .cmt-item .c{white-space:pre-wrap;word-break:break-word;color:var(--ink);font-size:15px;line-height:1.7}
  .cmt-item .reply-to{color:var(--blue);font-size:13px;margin-bottom:5px}
  .cmt-item .act{background:none;border:none;color:var(--blue);font-size:13px;
       cursor:pointer;font-family:inherit;padding:0;margin-top:9px}
  .cmt-item .act:hover{text-decoration:underline}
  .cmt-children{margin:13px 0 0 22px;padding-left:16px;border-left:2px solid var(--line);display:grid;gap:10px}
  .cmt-children .cmt-item{padding:12px 14px}
  .cmt-reply-form{margin-top:11px;display:none}
  .cmt-reply-form.on{display:block}
  .cmt-reply-form input,.cmt-reply-form textarea{width:100%;border:1px solid var(--line);border-radius:8px;
       background:var(--surface);color:var(--ink);padding:8px 11px;font-size:14px;font-family:inherit;margin-bottom:8px}
  .cmt-reply-form textarea{min-height:62px;resize:vertical}
  .cmt-reply-form button{background:var(--blue-fill);color:#fff;border:none;border-radius:8px;
       padding:7px 15px;font-size:13px;font-family:inherit;font-weight:600;cursor:pointer}
  .cmt-reply-form button:disabled{opacity:.55;cursor:not-allowed}
  .cmt-empty{color:var(--muted);text-align:center;padding:32px 0;border:1px dashed var(--line);border-radius:var(--radius)}
  @media(max-width:700px){.post h1{font-size:25px}.post .body{font-size:16px}.cmt-children{margin-left:8px;padding-left:10px}}
</style>
</head>
<body>
<header class="nav">
  <div class="nav-inner">
    <a class="brand" href="/">个人笔记 <span class="plane">📝</span></a>
    <button class="theme-toggle" id="themeToggle" type="button" aria-label="切换深色 / 浅色模式" title="切换深色 / 浅色模式">
      <svg class="i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
      <svg class="i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
    </button>
  </div>
</header>
<article class="post">
  <h1>${esc(p.title)}</h1>
  <div class="meta">${esc(cat)} · ${date}</div>
  <div class="body">${renderMarkdown(p.content)}</div>

  <section class="cmt" id="cmtSection">
    <h2>评论 <span id="cmtCount" style="font-size:15px;color:var(--muted);font-weight:400"></span></h2>
    <div class="tip">留下你的想法，也可以回复其他人的评论。无需登录，文明发言。</div>
    <form class="cmt-form" id="cmtForm">
      <label for="cmtName">昵称</label>
      <input id="cmtName" type="text" maxlength="20" placeholder="怎么称呼你" required>
      <textarea id="cmtText" maxlength="500" placeholder="说点什么吧（最多 500 字）" required></textarea>
      <div class="cmt-hp" aria-hidden="true"><label>网站<input name="website" type="text" tabindex="-1" autocomplete="off"></label></div>
      <div class="row">
        <button type="submit" id="cmtSubmit">发表评论</button>
        <span class="cmt-msg" id="cmtMsg"></span>
      </div>
    </form>
    <div class="cmt-list" id="cmtList"><div class="cmt-empty">加载中…</div></div>
  </section>

  <a class="back" href="/">← 返回首页</a>
</article>
<script>
(function () {
  var SLUG = ${JSON.stringify(p.slug)}
  var $ = function (id) { return document.getElementById(id) }
  var nameEl = $('cmtName'), textEl = $('cmtText'), msgEl = $('cmtMsg')
  var listEl = $('cmtList'), form = $('cmtForm'), submitBtn = $('cmtSubmit')

  // 昵称记忆
  try { nameEl.value = localStorage.getItem('pn-cmt-name') || '' } catch (e) {}
  function rememberName() { try { localStorage.setItem('pn-cmt-name', nameEl.value.trim()) } catch (e) {} }

  function say(text, cls) { msgEl.textContent = text || ''; msgEl.className = 'cmt-msg' + (cls ? ' ' + cls : '') }
  function fmt(ts) {
    var d = new Date(ts)
    var pad = function (n) { return n < 10 ? '0' + n : '' + n }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
  }
  // 全部用 textContent 写入，评论内容不会被当成 HTML 执行
  function buildItem(m, isChild) {
    var item = document.createElement('div')
    item.className = 'cmt-item' + (m.is_owner ? ' owner' : '')
    item.setAttribute('data-id', m.id)
    var head = document.createElement('div'); head.className = 'head'
    var av = document.createElement('div'); av.className = 'cmt-avatar'
    av.textContent = String(m.name || '?').trim().charAt(0).toUpperCase() || '?'
    var n = document.createElement('span'); n.className = 'n'; n.textContent = m.name
    head.appendChild(av); head.appendChild(n)
    if (m.is_owner) {
      var tag = document.createElement('span'); tag.className = 'owner-tag'; tag.textContent = '站长'
      head.appendChild(tag)
    }
    var t = document.createElement('span'); t.className = 't'; t.textContent = fmt(m.created_at)
    head.appendChild(t)
    item.appendChild(head)
    if (m.reply_to) {
      var rt = document.createElement('div'); rt.className = 'reply-to'; rt.textContent = '回复 @' + m.reply_to
      item.appendChild(rt)
    }
    var c = document.createElement('div'); c.className = 'c'; c.textContent = m.content
    item.appendChild(c)
    // 回复按钮：任意访客都能回复任意楼层
    var act = document.createElement('button'); act.type = 'button'; act.className = 'act'; act.textContent = '回复'
    act.onclick = function () {
      var box = item.querySelector('.cmt-reply-form')
      if (box) { box.classList.toggle('on'); if (box.classList.contains('on')) box.querySelector('textarea').focus() }
    }
    item.appendChild(act)

    var box = document.createElement('div'); box.className = 'cmt-reply-form'
    var rn = document.createElement('input'); rn.type = 'text'; rn.maxLength = 20; rn.placeholder = '你的昵称'
    rn.value = nameEl.value
    var rtext = document.createElement('textarea'); rtext.maxLength = 500; rtext.placeholder = '回复 @' + m.name
    var rbtn = document.createElement('button'); rbtn.type = 'button'; rbtn.textContent = '发表回复'
    var rmsg = document.createElement('span'); rmsg.className = 'cmt-msg'; rmsg.style.marginLeft = '10px'
    rbtn.onclick = function () {
      rememberName()
      rn.value = rn.value.trim() || nameEl.value.trim()
      submit(rn.value, rtext.value, m.id, rbtn, rmsg, box)
    }
    box.appendChild(rn); box.appendChild(rtext); box.appendChild(rbtn); box.appendChild(rmsg)
    item.appendChild(box)
    return { el: item, childrenBox: null }
  }

  function render(items) {
    $('cmtCount').textContent = items.length ? '（' + items.length + '）' : ''
    if (!items.length) { listEl.innerHTML = '<div class="cmt-empty">还没有评论，来抢沙发吧。</div>'; return }
    listEl.textContent = ''
    var byId = {}
    items.forEach(function (m) { byId[m.id] = { data: m, built: null } })
    var roots = []
    items.forEach(function (m) {
      if (m.parent_id && byId[m.parent_id]) {
        if (!byId[m.parent_id].kids) byId[m.parent_id].kids = []
        byId[m.parent_id].kids.push(m)
      } else roots.push(m)
    })
    function attach(node, container) {
      var b = buildItem(node, container !== listEl)
      container.appendChild(b.el)
      var kids = byId[node.id].kids || []
      if (kids.length) {
        var box = document.createElement('div'); box.className = 'cmt-children'
        kids.forEach(function (k) { attach(k, box) })
        b.el.appendChild(box)
      }
    }
    roots.forEach(function (m) { attach(m, listEl) })
  }

  async function load() {
    try {
      var r = await fetch('/api/public/post-comments/' + encodeURIComponent(SLUG), { cache: 'no-store' })
      var d = await r.json()
      if (!Array.isArray(d.comments)) throw new Error(d.error || '读取失败')
      render(d.comments)
    } catch (e) { listEl.innerHTML = '<div class="cmt-empty">评论加载失败：' + String(e.message) + '</div>' }
  }

  async function submit(name, content, parentId, btn, msgNode, box) {
    var mnode = msgNode || msgEl
    if (!name) { mnode.textContent = '请填写昵称'; mnode.className = 'cmt-msg err'; return }
    if (!content.trim()) { mnode.textContent = '请填写内容'; mnode.className = 'cmt-msg err'; return }
    btn.disabled = true
    mnode.textContent = '发布中…'
    mnode.className = 'cmt-msg'
    try {
      var r = await fetch('/api/post-comments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: SLUG, name: name, content: content, parent_id: parentId || 0,
          website: form.querySelector('[name=website]') ? form.querySelector('[name=website]').value : '' })
      })
      var d = await r.json()
      if (!r.ok || d.error) throw new Error(d.error || '发布失败')
      if (box) { box.classList.remove('on'); box.querySelector('textarea').value = ''; mnode.textContent = '' }
      else { textEl.value = ''; say('评论已发布', 'ok') }
      await load()
    } catch (e) {
      mnode.textContent = '发布失败：' + e.message
      mnode.className = 'cmt-msg err'
    }
    btn.disabled = false
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault()
    rememberName()
    submit(nameEl.value.trim(), textEl.value, 0, submitBtn, msgEl, null)
  })
  load()
})()
</script>
<script src="/assets/theme.js"></script>
</body>
</html>`)
})

/* ==========================================================================
   六·B、图片上传与读取（R2 存储）
   --------------------------------------------------------------------------
   /api/admin/upload：登录后上传图片，返回 /img/... 地址，正文和封面都用它。
   /img/*：按 key 从 R2 读图，长期缓存（图片地址一旦生成就不变）。
   ========================================================================== */

/** 从文本里提取所有 /img/... 引用（去重） */
function extractMediaUrls(text) {
  var s = String(text || '')
  var out = []
  var re = /\/img\/[\w./-]+/g
  var m
  while ((m = re.exec(s))) {
    if (out.indexOf(m[0]) < 0) out.push(m[0])
  }
  return out
}

/**
 * 这张图如果已经没有任何文章在用（封面或正文），就从 R2 删掉。
 * 先查引用再删，避免同一张图被别的文章/正文复用时误删。
 */
async function deleteMediaIfUnused(env, url) {
  if (!url || !env.MEDIA) return false
  var m = String(url).match(/^\/img\/([\w./-]+)$/)
  if (!m) return false
  var key = m[1]
  if (key.indexOf('..') >= 0) return false

  var row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM posts WHERE cover=? OR content LIKE ?'
  ).bind(url, '%' + url + '%').first()
  if (row && row.n > 0) return false

  try {
    await env.MEDIA.delete(key)
    return true
  } catch (e) {
    return false
  }
}

// 图片与视频都走同一个上传接口，存到 R2
const UPLOAD_TYPES = {  'image/jpeg': { ext: 'jpg',  max: 5 * 1024 * 1024,  dir: 'covers' },
  'image/png':  { ext: 'png',  max: 5 * 1024 * 1024,  dir: 'covers' },
  'image/webp': { ext: 'webp', max: 5 * 1024 * 1024,  dir: 'covers' },
  'image/gif':  { ext: 'gif',  max: 5 * 1024 * 1024,  dir: 'covers' },
  'video/mp4':  { ext: 'mp4',  max: 50 * 1024 * 1024, dir: 'videos' },
  'video/webm': { ext: 'webm', max: 50 * 1024 * 1024, dir: 'videos' },
  'video/ogg':  { ext: 'ogg',  max: 50 * 1024 * 1024, dir: 'videos' }
}

app.post('/api/admin/upload', requireAuth, async (c) => {
  if (!c.env.MEDIA) return c.json({ error: '存储未配置（缺 R2 绑定）' }, 500)
  let form
  try { form = await c.req.parseBody() } catch { return c.json({ error: '表单解析失败' }, 400) }
  const file = form.file
  if (!(file instanceof File)) return c.json({ error: '没有收到文件' }, 400)
  const cfg = UPLOAD_TYPES[file.type]
  if (!cfg) return c.json({ error: '只支持 jpg/png/webp/gif 图片，或 mp4/webm/ogg 视频' }, 400)
  if (file.size > cfg.max) {
    return c.json({ error: (cfg.dir === 'videos' ? '视频' : '图片') + '太大（上限 ' + (cfg.max / 1024 / 1024) + 'MB）' }, 400)
  }
  const key = cfg.dir + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + cfg.ext
  await c.env.MEDIA.put(key, file.stream(), { httpMetadata: { contentType: file.type } })
  return c.json({ ok: true, url: '/img/' + key })
})

/**
 * 附件上传：PDF / Word / Excel / PPT / 文本 / 压缩包 / 音频等。
 * 按扩展名白名单（浏览器给的 MIME 不一定准），key 只含 ASCII，
 * 原始文件名放进 customMetadata，下载时用它做 Content-Disposition。
 * 返回的 URL 带 ?dl=1，读者点开即下载原文件。
 */
const ATTACH_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  zip: 'application/zip',
  rar: 'application/x-rar-compressed',
  '7z': 'application/x-7z-compressed',
  json: 'application/json',
  xml: 'application/xml',
  epub: 'application/epub+zip',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4'
}
const ATTACH_MAX = 50 * 1024 * 1024

app.post('/api/admin/upload-attachment', requireAuth, async (c) => {
  if (!c.env.MEDIA) return c.json({ error: '存储未配置（缺 R2 绑定）' }, 500)
  let form
  try { form = await c.req.parseBody() } catch { return c.json({ error: '表单解析失败' }, 400) }
  const file = form.file
  if (!(file instanceof File)) return c.json({ error: '没有收到文件' }, 400)
  const name = String(file.name || 'attachment')
  const ext = (name.split('.').pop() || '').toLowerCase()
  const contentType = ATTACH_TYPES[ext]
  if (!contentType) return c.json({ error: '不支持的文件类型：.' + ext + '（支持 PDF / Word / Excel / PPT / 文本 / 压缩包 / 音频等）' }, 400)
  if (file.size > ATTACH_MAX) return c.json({ error: '附件太大（上限 50MB）' }, 400)
  const key = 'files/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext
  await c.env.MEDIA.put(key, file.stream(), {
    httpMetadata: { contentType },
    customMetadata: { originalName: name.slice(0, 200) }
  })
  return c.json({ ok: true, url: '/img/' + key + '?dl=1', name, size: file.size })
})

app.get('/img/*', async (c) => {
  if (!c.env.MEDIA) return c.text('存储未配置', 500)
  let key
  try { key = decodeURIComponent(c.req.path.slice(5)) } catch { return c.text('Bad request', 400) }
  if (!/^[\w./-]+$/.test(key) || key.includes('..')) return c.text('Bad request', 400)

  // 先取元数据：拿大小给 Content-Length / Range 用，也避免整对象先读一遍
  const head = await c.env.MEDIA.head(key)
  if (!head) return c.text('图片不存在', 404)

  const headers = new Headers()
  head.writeHttpMetadata(headers)
  if (!headers.has('cache-control')) headers.set('cache-control', 'public, max-age=31536000, immutable')
  headers.set('etag', head.httpEtag)
  headers.set('accept-ranges', 'bytes')
  // ?dl=1 时按附件下载（附件、历史卫星图原图用），普通 <img>/<video> 请求不受影响。
  // 有 originalName 时用它，做了 ASCII 兜底 + RFC 5987 编码，中文文件名也能正确保存。
  if (c.req.query('dl')) {
    var orig = (head.customMetadata && head.customMetadata.originalName) || key.split('/').pop()
    var ascii = String(orig).replace(/[\x00-\x1f\x7f"\\]/g, '_')
    headers.set('content-disposition',
      'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(orig))
  }

  const size = head.size
  const rangeHeader = c.req.header('range')
  if (rangeHeader) {
    // 只处理单区间（bytes=a-b / a- / -n）；多区间按整份返回，浏览器不会用这种写法
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
    const invalid = () => new Response(null, {
      status: 416,
      headers: { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' }
    })
    if (!m || (m[1] === '' && m[2] === '')) return invalid()

    let start, end
    if (m[1] === '') {
      const suffix = parseInt(m[2], 10)
      if (!suffix) return invalid()
      start = Math.max(0, size - suffix)
      end = size - 1
    } else {
      start = parseInt(m[1], 10)
      end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1)
    }
    if (start > end || start >= size) return invalid()

    const part = await c.env.MEDIA.get(key, { range: { offset: start, length: end - start + 1 } })
    if (!part) return c.text('图片不存在', 404)
    headers.set('content-range', `bytes ${start}-${end}/${size}`)
    headers.set('content-length', String(end - start + 1))
    return new Response(part.body, { status: 206, headers })
  }

  const obj = await c.env.MEDIA.get(key)
  if (!obj) return c.text('图片不存在', 404)
  // 显式给总长度：否则大文件下载时浏览器看不到总大小和进度
  headers.set('content-length', String(size))
  return new Response(obj.body, { headers })
})

/* ==========================================================================
   六·C、草稿（存 R2）
   --------------------------------------------------------------------------
   草稿不入库，直接以 JSON 存到 R2 的 drafts/ 下；
   发布文章后草稿不会自动删，留在草稿箱里，需要时手动删。
   ========================================================================== */

const DRAFT_PREFIX = 'drafts/'

app.post('/api/admin/drafts', requireAuth, async (c) => {
  if (!c.env.MEDIA) return c.json({ error: '存储未配置（缺 R2 绑定）' }, 500)
  const b = await c.req.json().catch(() => ({}))
  const draft = {
    title: (b.title || '').trim(),
    category: CATEGORIES[b.category] ? b.category : 'notes',
    summary: (b.summary || '').trim(),
    cover: (b.cover || '').trim(),
    date: b.date || '',
    content: b.content || '',
    editId: b.editId || '',
    updated_at: Date.now()
  }
  const key = DRAFT_PREFIX + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.json'
  await c.env.MEDIA.put(key, JSON.stringify(draft), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      title: draft.title.slice(0, 120),
      updated_at: String(draft.updated_at),
      category: draft.category
    }
  })
  return c.json({ ok: true, id: key })
})

app.get('/api/admin/drafts', requireAuth, async (c) => {
  if (!c.env.MEDIA) return c.json({ error: '存储未配置（缺 R2 绑定）' }, 500)
  const list = await c.env.MEDIA.list({ prefix: DRAFT_PREFIX, limit: 100 })
  const drafts = []
  for (const obj of list.objects) {
    const item = await c.env.MEDIA.get(obj.key)
    if (!item) continue
    let d = {}
    try { d = await item.json() } catch {}
    drafts.push({
      id: obj.key,
      title: d.title || '（无标题草稿）',
      category: d.category || 'notes',
      updated_at: d.updated_at || 0
    })
  }
  drafts.sort((a, b) => b.updated_at - a.updated_at)
  return c.json({ drafts })
})

app.get('/api/admin/drafts/*', requireAuth, async (c) => {
  if (!c.env.MEDIA) return c.json({ error: '存储未配置（缺 R2 绑定）' }, 500)
  let key
  try {
    key = decodeURIComponent(c.req.path.replace('/api/admin/drafts/', ''))
  } catch {
    return c.json({ error: '无效草稿' }, 400)
  }
  if (!key.startsWith(DRAFT_PREFIX) || key.includes('..')) return c.json({ error: '无效草稿' }, 400)
  const obj = await c.env.MEDIA.get(key)
  if (!obj) return c.json({ error: '草稿不存在' }, 404)
  let draft = {}
  try {
    draft = await obj.json()
  } catch {
    return c.json({ error: '草稿损坏' }, 500)
  }
  return c.json({ draft })
})

app.delete('/api/admin/drafts/*', requireAuth, async (c) => {
  if (!c.env.MEDIA) return c.json({ error: '存储未配置（缺 R2 绑定）' }, 500)
  let key
  try {
    key = decodeURIComponent(c.req.path.replace('/api/admin/drafts/', ''))
  } catch {
    return c.json({ error: '无效草稿' }, 400)
  }
  if (!key.startsWith(DRAFT_PREFIX) || key.includes('..')) return c.json({ error: '无效草稿' }, 400)
  await c.env.MEDIA.delete(key)
  return c.json({ ok: true })
})

/* ==========================================================================
   七、兜底：静态资源
   --------------------------------------------------------------------------
   放在最后。任何前面没匹配上的路径，都当作「要一个文件」来处理，
   这样首页、3D 游戏页、GLB 模型、CSS 都能正常返回。
   ========================================================================== */

app.all('*', async (c) => {
  const file = await getContent(c.env, c.req.path)
  if (file) return new Response(file.body, { headers: file.headers })
  return c.text('页面不存在', 404)
})

export default app