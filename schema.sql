-- 个人笔记 · 数据库结构
--
-- 一般不需要手动执行：程序在第一次访问时会自动建表。
-- 这里的 SQL 是给你「想手动查看或备份数据」时用的。
--
--   npx wrangler d1 execute personal_notes --file=schema.sql

CREATE TABLE IF NOT EXISTS posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  slug       TEXT    UNIQUE NOT NULL,   -- 网址名，如 weather-in-ningbo
  title      TEXT    NOT NULL,          -- 标题
  category   TEXT    NOT NULL DEFAULT 'notes',  -- travel/notes/sports/visit
  summary    TEXT    NOT NULL DEFAULT '',       -- 列表页那一句摘要
  content    TEXT    NOT NULL DEFAULT '',       -- 正文（Markdown）
  cover      TEXT,                              -- 封面图地址，可空
  created_at INTEGER NOT NULL,          -- 发布时间戳（毫秒）
  updated_at INTEGER NOT NULL           -- 最后修改时间戳
);

-- 按栏目查文章时会用到这个索引
CREATE INDEX IF NOT EXISTS idx_posts_cat ON posts(category, created_at DESC);

-- 留言板：访客无需登录即可留言；ip / ua 仅用于限流，不对外显示
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,          -- 昵称
  content    TEXT    NOT NULL,          -- 留言内容
  ip         TEXT,                     -- 访客 IP（限流用）
  ua         TEXT,                     -- 浏览器标识（限流用）
  created_at INTEGER NOT NULL,         -- 留言时间戳（毫秒）
  reply      TEXT    NOT NULL DEFAULT '', -- 站长回复，空表示未回复
  replied_at INTEGER                   -- 回复时间戳（毫秒），未回复为空
);

CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(created_at DESC);

-- 模块顺序：导航栏的显示顺序，后台可调整
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 评论区：每条留言下可有多条评论，访客直接评论，站长在后台回复
CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,          -- 所属留言 id
  name       TEXT    NOT NULL,          -- 评论者昵称
  content    TEXT    NOT NULL,          -- 评论内容
  is_owner   INTEGER NOT NULL DEFAULT 0, -- 1 = 站长回复
  ip         TEXT,                     -- 限流用，不对外显示
  ua         TEXT,                     -- 限流用，不对外显示
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comments_msg ON comments(message_id, created_at);

-- 文章评论区：每篇文章（按 slug）下可有多条评论，任意访客都能回复任意楼层。
-- parent_id 指向被回复的评论；reply_to 存被回复者昵称，用于显示「回复 @某人」。
CREATE TABLE IF NOT EXISTS post_comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  slug       TEXT    NOT NULL,          -- 文章网址名，对应 posts.slug
  parent_id  INTEGER NOT NULL DEFAULT 0,-- 回复哪条评论，0 = 顶层评论
  reply_to   TEXT    NOT NULL DEFAULT '',-- 被回复者昵称，显示「回复 @某人」
  name       TEXT    NOT NULL,          -- 评论者昵称
  content    TEXT    NOT NULL,          -- 评论内容
  is_owner   INTEGER NOT NULL DEFAULT 0,-- 1 = 站长
  ip         TEXT,                     -- 限流用，不对外显示
  ua         TEXT,                     -- 限流用，不对外显示
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_post_comments_slug ON post_comments(slug, created_at, id);