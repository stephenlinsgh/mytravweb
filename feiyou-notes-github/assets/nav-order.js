/**
 * 导航栏模块顺序
 * ---------------------------------------------------------------------------
 * 后台「模块顺序」界面保存的顺序，由这里在页面加载后应用到导航。
 * 显式给 <a data-module="..."> 排序，保留原有的 class（active）和属性。
 * 接口失败时静默降级——HTML 里本来就写好了默认顺序，不影响浏览。
 */
(function () {
  var nav = document.querySelector('.nav-links')
  if (!nav) return
  fetch('/api/public/nav-order', { credentials: 'same-origin' })
    .then(function (r) { return r.json() })
    .then(function (d) {
      var order = d && d.order
      if (!Array.isArray(order) || !order.length) return
      var links = {}
      var nodes = nav.querySelectorAll('a[data-module]')
      for (var i = 0; i < nodes.length; i++) {
        links[nodes[i].getAttribute('data-module')] = nodes[i]
      }
      var frag = document.createDocumentFragment()
      order.forEach(function (id) { if (links[id]) frag.appendChild(links[id]) })
      // 配置里没有的模块（老页面）追加到末尾，保证不丢导航项
      for (var i = 0; i < nodes.length; i++) {
        if (!order.some(function (id) { return id === nodes[i].getAttribute('data-module') })) {
          frag.appendChild(nodes[i])
        }
      }
      nav.appendChild(frag)
    })
    .catch(function () {})
})()

/**
 * 彩蛋：连点导航栏「关于」5 次，进入独立的尺规作图板 /compass/
 * ---------------------------------------------------------------------------
 * 用 sessionStorage 累计次数（同源同标签页跨页面保留），60 秒内有效，
 * 超时或未达标自动重新计数。前几次点击照常跳转，不破坏正常导航；
 * 第 5 次拦截默认行为改道。达成后清空计数，可重复触发。
 */
;(function () {
  var nav = document.querySelector('.nav-links')
  if (!nav) return
  var KEY = 'pn-egg-compass', GAP = 60000, NEED = 5
  // 已经在关于页时，前 4 次点击不刷新页面，让连点更顺
  var onAbout = /^\/(about|about\.html)\/?$/.test(location.pathname)

  nav.addEventListener('click', function (e) {
    var t = e.target
    var a = t && t.closest ? t.closest('a[data-module="about"]') : null
    if (!a || !nav.contains(a)) return

    var now = Date.now(), state = null
    try { state = JSON.parse(sessionStorage.getItem(KEY) || 'null') } catch (err) {}
    if (!state || now - state.t > GAP) state = { n: 0, t: now }
    state.n += 1
    state.t = now

    if (state.n >= NEED) {
      try { sessionStorage.removeItem(KEY) } catch (err) {}
      e.preventDefault()
      location.href = '/compass/'
      return
    }
    try { sessionStorage.setItem(KEY, JSON.stringify(state)) } catch (err) {}
    if (onAbout) e.preventDefault()
  }, true)
})()
