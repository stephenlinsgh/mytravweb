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
