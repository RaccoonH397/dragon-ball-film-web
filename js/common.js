/* ============================================================
   DragonBallFilm · SCOUTER 控制台 · 交互脚本
   ★ 核心彩蛋：主创头像悬停 → 超级赛亚人形态 + 气焰爆发
   ============================================================ */
(function () {
  'use strict';

  function ready(fn) {
    if (document.readyState !== 'loading') fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  ready(function () {
    // ---------- 1. 主创头像悬停彩蛋（原生 JS，稳健版） ----------
    // 顶栏头像: #td #avator / #rac #avator，气焰: #td .aura / #rac .aura
    // 首页主创档案区: .creator[data-sprite]，同样支持
    var eggPairs = [
      { root: '#td', normal: '../imgs/sprite tiandao.png', ssj: '../imgs/sprite tiandaossj.png' },
      { root: '#rac', normal: '../imgs/sprite raccoon.png', ssj: '../imgs/sprite raccoonssj.png' }
    ];

    eggPairs.forEach(function (p) {
      var root = document.querySelector(p.root);
      if (!root) return;
      var face = root.querySelector('#avator img') || root.querySelector('.face');
      var aura = root.querySelector('.aura') || root.querySelector('.aur');
      if (!face) return;

      function enter() {
        face.src = p.ssj;
        face.classList.add('ssj');
        if (aura) aura.classList.add('on');
      }
      function leave() {
        face.src = p.normal;
        face.classList.remove('ssj');
        if (aura) aura.classList.remove('on');
      }
      root.addEventListener('mouseenter', enter);
      root.addEventListener('mouseleave', leave);
      // 触屏：点击也能触发彩蛋
      root.addEventListener('touchstart', enter, { passive: true });
      root.addEventListener('touchend', function () { setTimeout(leave, 900); });
    });

    // 首页主创档案区头像（.creator[data-sprite]）
    document.querySelectorAll('.creator[data-sprite]').forEach(function (box) {
      var normal = box.getAttribute('data-sprite');
      var ssj = box.getAttribute('data-ssj');
      var face = box.querySelector('.face');
      var aura = box.querySelector('.aur');
      if (!face) return;
      box.addEventListener('mouseenter', function () {
        face.src = ssj;
        if (aura) aura.style.opacity = '1';
      });
      box.addEventListener('mouseleave', function () {
        face.src = normal;
        if (aura) aura.style.opacity = '0';
      });
    });

    // ---------- 2. 侧边栏 hover 高亮（兼容原逻辑） ----------
    document.querySelectorAll('.left li').forEach(function (li) {
      li.addEventListener('mouseenter', function () { li.classList.add('active'); });
      li.addEventListener('mouseleave', function () { li.classList.remove('active'); });
    });

    console.log('⟡ SCOUTER · 交互脚本已加载 · 头像彩蛋已激活 ⟡');
  });
})();
