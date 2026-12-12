/**
 * 把 4 张上海历史卫星影像的「原图」上传到 R2，供页面下载按钮取回。
 *
 * 前置：npx wrangler login（本机 wrangler 未登录时先跑一次）
 * 用法：node scripts/upload-shanghai-originals.mjs [源目录] [--local]
 *       不带 --local 传线上 R2；带 --local 写本地模拟 R2（自测用）
 *
 * 4 张合计约 3.2 GB，在 R2 免费额度（10 GB-month 存储、出流量免费）内。
 * 预览图不上传，它们已经作为静态文件放在 feiyou-notes-github/assets/shanghai/。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'

const SRC = process.argv[2] && !process.argv[2].startsWith('--')
  ? process.argv[2]
  : String.raw`C:\Users\steph\Documents\AAA我的文件\课外\上海历史卫星图`
const LOCAL = process.argv.includes('--local')
const BUCKET = 'personal-notes-media'
const WRANGLER = path.resolve('node_modules/wrangler/bin/wrangler.js')

const FILES = [
  ['1980-9-12   3D3C1216-300668A010_e.tif', '1980.tif', 'image/tiff'],
  ['1994年上海历史影像图（原图）.jpg', '1994.jpg', 'image/jpeg'],
  ['2000-5-20.jpg', '2000.jpg', 'image/jpeg'],
  ['2010-8-13.tif', '2010.tif', 'image/tiff']
]

if (!existsSync(WRANGLER)) {
  console.error('找不到 wrangler：请在 mytravweb 目录下运行本脚本')
  process.exit(1)
}

console.log('源目录：' + SRC)
console.log('目标：' + (LOCAL ? '本地模拟 R2' : BUCKET + '（线上）'))
console.log('')

let failed = 0
for (const [src, dst, type] of FILES) {
  const file = path.join(SRC, src)
  if (!existsSync(file)) {
    console.error('× 缺少源文件：' + file)
    failed++
    continue
  }
  const mb = (statSync(file).size / 1048576).toFixed(0)
  const args = [
    WRANGLER, 'r2', 'object', 'put', BUCKET + '/originals/' + dst,
    '--file', file, '--content-type', type
  ]
  if (LOCAL) args.push('--local')
  console.log('→ 上传 ' + dst + '（' + mb + ' MB）…')
  const r = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (r.status !== 0) {
    console.error('× 上传失败：' + dst)
    failed++
  } else {
    console.log('✓ ' + dst + ' 完成')
  }
}

console.log('')
if (failed) {
  console.error(failed + ' 个文件上传失败')
  process.exit(1)
}
console.log('全部完成。页面下载链接：/img/originals/1980.tif?dl=1 等 4 条')
if (LOCAL) console.log('（--local 只写入本地模拟 R2，线上仍需不带 --local 再跑一次）')
