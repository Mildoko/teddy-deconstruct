/* 泰迪解构 — Teddy Deconstruct.
 *
 * 体素泰迪熊立在展厅里。底部三件「仪器」不叫炮台、也不排队：
 * 每件仪器只认一种材质，触击后向整只熊发出一次共鸣脉冲，
 * 清掉当前「暴露在外」的所有该材质方块。
 *
 * 设计约束（来自设计分析）：
 *   1. 没有失败态 —— 只有「充能还没回来」，等一等就能继续。纯 IAA 下不制造挫败。
 *   2. 遮挡按「六个面中任一面朝外」判定，而不是「必须朝向镜头」。
 *      旋转只决定「你能不能看见它」，不决定「你能不能打到它」。
 *      这样玩家不会因为没转到背面而吃亏（Cube Land 的自动旋转兜底，这里收进规则本身）。
 *   3. 拆解顺序天然由遮挡决定：外层先掉，内层后露。策略来自「现在打哪个材质不会卡住自己」。
 */
(function () {
  'use strict';

  var GAME = window.GAME || {};
  var canvas = document.getElementById('game');
  var parentWindow = window.parent && window.parent !== window ? window.parent : null;

  function post(message) {
    if (!parentWindow) return;
    message.source = 'dsh-game-studio';
    try { parentWindow.postMessage(message, '*'); } catch (e) { /* host may be gone */ }
  }
  function reportError(text) { post({ type: 'error', message: String(text).slice(0, 300) }); }
  window.addEventListener('error', function (event) { reportError(event.message || event.error || 'error'); });
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event.reason;
    reportError((reason && reason.message) || reason || 'unhandled rejection');
  });

  /* 1. RULES */
  var DEFAULTS = {
    collapseAt: 0.22,     // 剩余比例低于此值时进入崩塌收尾
    maxCharges: 3,        // 共享充能格：三件仪器共用一个池
    regenSeconds: 3.4,    // 一格充能回复时间
    voxelSize: 0.46,      // 单个体素的边长
    autoSpin: 0.55,       // 空闲自转速度（弧度/秒）
    seed: 7,
    palette: {
      chestnut: '#a9663c', honey: '#e2a44e', moss: '#7d9b62',
      berry: '#b85c5c', cream: '#e8dcc0', glow: '#ffb765'
    }
  };
  function merge(fallback, value) {
    if (typeof fallback === 'number') return typeof value === 'number' && isFinite(value) ? value : fallback;
    if (typeof fallback === 'string') return typeof value === 'string' && value ? value : fallback;
    if (typeof fallback === 'boolean') return typeof value === 'boolean' ? value : fallback;
    var out = {};
    for (var key in fallback) out[key] = merge(fallback[key], value && typeof value === 'object' ? value[key] : undefined);
    return out;
  }
  var R = merge(DEFAULTS, GAME.rules || {});
  var SLOTS = GAME.slots || {};
  var ASSETS = GAME.assets || {};
  var TITLE = GAME.title || '泰迪解构';
  // 实际标题下面会按当前模型覆盖
  function customArt(slot) { return !!(SLOTS[slot] && SLOTS[slot].custom && ASSETS[slot]); }

  /* 2. RENDERER */
  var THREE = window.THREE;
  var renderer;
  try {
    if (!THREE) throw new Error('three.js runtime missing');
    renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch (error) {
    var note = document.createElement('div');
    note.textContent = '这台设备没有可用的 WebGL（' + (error && error.message || error) + '）。';
    note.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;'
      + 'color:#fff;font:16px system-ui,sans-serif;text-align:center;background:#241c18';
    document.body.appendChild(note);
    reportError('WebGL unavailable: ' + (error && error.message || error));
    window.__gameState = function () { return { phase: 'error', score: 0, renderer: 'none' }; };
    return;
  }
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.35;
  renderer.setClearColor(0x000000, 0);

  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(34, 1, 0.1, 400);

  /* 3. HELPERS */
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function color(hex) { return new THREE.Color(hex); }
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  var rand = mulberry32(Math.round(R.seed) * 2654435761);

  function radialTexture(stops, size) {
    var c = document.createElement('canvas');
    c.width = c.height = size || 128;
    var g = c.getContext('2d');
    var grad = g.createRadialGradient(c.width / 2, c.height / 2, 0, c.width / 2, c.height / 2, c.width / 2);
    for (var i = 0; i < stops.length; i++) grad.addColorStop(stops[i][0], stops[i][1]);
    g.fillStyle = grad;
    g.fillRect(0, 0, c.width, c.height);
    var texture = new THREE.CanvasTexture(c);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  }
  var GLOW = radialTexture([[0, 'rgba(255,222,170,1)'], [0.3, 'rgba(255,183,101,0.5)'], [1, 'rgba(255,150,50,0)']]);
  var BLOBSHADOW = radialTexture([[0, 'rgba(0,0,0,0.55)'], [0.6, 'rgba(0,0,0,0.22)'], [1, 'rgba(0,0,0,0)']], 64);

  /* 4. LIGHTING — 展厅：一盏顶光 + 环境补光 + 一圈冷色轮廓光 */
  scene.add(new THREE.HemisphereLight('#ffe6c2', '#3a2a20', 1.15));
  var keyLight = new THREE.DirectionalLight('#ffd9a8', 2.1);
  keyLight.position.set(6, 14, 9);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(1024, 1024);
  keyLight.shadow.camera.near = 1;
  keyLight.shadow.camera.far = 60;
  keyLight.shadow.camera.left = -12;
  keyLight.shadow.camera.right = 12;
  keyLight.shadow.camera.top = 14;
  keyLight.shadow.camera.bottom = -10;
  keyLight.shadow.bias = -0.0012;
  scene.add(keyLight);
  var rim = new THREE.DirectionalLight('#8fd4ff', 0.75);
  rim.position.set(-8, 5, -9);
  scene.add(rim);
  var fill = new THREE.PointLight('#ffb765', 14, 30, 2);
  fill.position.set(0, 1.2, 6);
  scene.add(fill);

  /* 5. 背景 —— 用插槽图铺在后景 */
  if (customArt('background')) {
    var bgTexture = new THREE.TextureLoader().load(ASSETS.background);
    bgTexture.colorSpace = THREE.SRGBColorSpace;
    var backdrop = new THREE.Mesh(
      new THREE.PlaneGeometry(120, 180),
      new THREE.MeshBasicMaterial({ map: bgTexture, depthWrite: false })
    );
    backdrop.position.set(0, 6, -34);
    scene.add(backdrop);
  }

  /* 展台 */
  var pedestal = new THREE.Mesh(
    new THREE.CylinderGeometry(4.6, 5.0, 0.7, 48),
    new THREE.MeshLambertMaterial({ color: '#3a2c22' })
  );
  pedestal.position.y = -0.35;
  pedestal.receiveShadow = true;
  scene.add(pedestal);
  var pedestalTop = new THREE.Mesh(
    new THREE.CylinderGeometry(4.55, 4.55, 0.08, 48),
    new THREE.MeshLambertMaterial({ color: '#6b5238' })
  );
  pedestalTop.position.y = 0.02;
  pedestalTop.receiveShadow = true;
  scene.add(pedestalTop);
  var haloDisc = new THREE.Mesh(
    new THREE.PlaneGeometry(11, 11),
    new THREE.MeshBasicMaterial({ map: GLOW, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.5 })
  );
  haloDisc.rotation.x = -Math.PI / 2;
  haloDisc.position.y = 0.07;
  scene.add(haloDisc);

  /* 6. 泰迪熊体素模型
   * 用整数格坐标生成：先在「格空间」里画一只坐着的熊，再整体居中。
   * 材质 0=毛绒(棕) 1=棉絮(白) 2=缝线(墨)
   */
  /* 五种补丁色。同色 = 可以射 → 命中后整块连通区域一起消失。
     比起"材质"（毛绒/棉絮/缝线），颜色是玩家零学习成本的规则。 */
  var PAL = R.palette || {};
  var PATCH_COLORS = [
    { key: 'chestnut', name: '栗棕', color: PAL.chestnut || '#a9663c' },
    { key: 'honey',    name: '蜂蜜', color: PAL.honey    || '#e2a44e' },
    { key: 'moss',     name: '苔绿', color: PAL.moss     || '#7d9b62' },
    { key: 'berry',    name: '莓红', color: PAL.berry    || '#b85c5c' },
    { key: 'cream',    name: '奶白', color: PAL.cream    || '#e8dcc0' }
  ];
  var MATERIALS = PATCH_COLORS;

  var cells = {};            // "x,y,z" -> voxel
  var voxelList = [];
  function put(x, y, z, m) {
    var k = x + ',' + y + ',' + z;
    if (cells[k]) { cells[k].m = m; return; }
    var v = { x: x, y: y, z: z, m: m, m0: m, alive: true, mesh: null, birth: 0, fade: 0 };
    cells[k] = v;
    voxelList.push(v);
  }
  function box(x0, x1, y0, y1, z0, z1, m) {
    for (var x = x0; x <= x1; x++)
      for (var y = y0; y <= y1; y++)
        for (var z = z0; z <= z1; z++) put(x, y, z, m);
  }

  /* 椭球体素化：用隐式函数判定，边缘自然圆润，比矩形堆叠像多了。
     坐标系：x 左右，y 向上，z 朝向观众（越大越靠前）。 */
  function ellipsoid(cx0, cy0, cz0, rx, ry, rz, mat) {
    var x0 = Math.floor(cx0 - rx), x1 = Math.ceil(cx0 + rx);
    var y0 = Math.floor(cy0 - ry), y1 = Math.ceil(cy0 + ry);
    var z0 = Math.floor(cz0 - rz), z1 = Math.ceil(cz0 + rz);
    for (var x = x0; x <= x1; x++) {
      for (var y = y0; y <= y1; y++) {
        for (var z = z0; z <= z1; z++) {
          var dx = (x - cx0) / rx, dy = (y - cy0) / ry, dz = (z - cz0) / rz;
          if (dx * dx + dy * dy + dz * dz <= 1.0) {
            put(x, y, z, (typeof mat === 'function') ? mat(x, y, z, dx, dy, dz) : mat);
          }
        }
      }
    }
  }

  /** 沿曲线画一条连续的「管」：逐点采样并在半径内填充，
   *  保证相邻截面重叠，绝不会断成一截截。
   *  用于尾巴、角、触手这类细长结构。 */
  function tube(pts, radii, step) {
    for (var i = 0; i < pts.length - 1; i++) {
      var a = pts[i], b = pts[i + 1];
      var ra = radii[i], rb = radii[i + 1];
      var seg = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / (step || 0.5)));
      for (var t = 0; t <= seg; t++) {
        var k = t / seg;
        var cx0 = a[0] + (b[0] - a[0]) * k;
        var cy0 = a[1] + (b[1] - a[1]) * k;
        var cz0 = a[2] + (b[2] - a[2]) * k;
        var r = ra + (rb - ra) * k;
        ellipsoid(cx0, cy0, cz0, r, r, r, 0);
      }
    }
  }

  // 只在该位置已被占据时上色（用于描五官，不会凭空多出方块）
  function paint(x, y, z, m) {
    var v = cells[x + ',' + y + ',' + z];
    if (v) v.m = m;
  }
  /** 沿 +z 找到该 (x,y) 列上最靠前的体素并上色。
   *  五官必须落在可见表面上，否则会被前面的方块挡住。 */
  function paintFront(x, y, m, fromZ) {
    var start = (fromZ === undefined) ? 40 : fromZ;
    for (var z = start; z >= -40; z--) {
      var v = cells[x + ',' + y + ',' + z];
      if (v) { if (Math.abs(z) < 30) v.m = m; return true; }
    }
    return false;
  }
  function paintBall(cx0, cy0, cz0, r, m) {
    for (var x = Math.floor(cx0 - r); x <= Math.ceil(cx0 + r); x++)
      for (var y = Math.floor(cy0 - r); y <= Math.ceil(cy0 + r); y++) {
        var dx = x - cx0, dy = y - cy0;
        if (dx * dx + dy * dy <= r * r) paintFront(x, y, m);
      }
  }

  /* ─────────────────────────────────────────────────────
     模型注册表
     每个模型 = 一组椭球 + 一个脸片锚点 + 一个表情。
     形状只用 ellipsoid / paintBall 描述，换模型就是换一段数据。
     ───────────────────────────────────────────────────── */

  var MODELS = {};

  /* 泰迪熊：大头、球耳、梨形身、短粗四肢 */
  MODELS.teddy = {
    name: '泰迪熊',
    face: { x: 0, y: 21.0, z: 8.2 },
    faceScale: 0.36,
    build: function () {
      var HEAD_Y = 21.0, HEAD_R = 7.0, BODY_Y = 10.0;
      ellipsoid(0, BODY_Y + 1.5, 0, 6.2, 5.0, 5.4, 0);
      ellipsoid(0, BODY_Y - 2.4, 0.5, 7.0, 4.2, 6.0, 0);
      ellipsoid(0, HEAD_Y, 0, HEAD_R, HEAD_R * 0.94, HEAD_R * 0.92, 0);
      ellipsoid(-5.6, HEAD_Y + 5.6, -0.8, 2.9, 2.9, 2.2, 0);
      ellipsoid(5.6, HEAD_Y + 5.6, -0.8, 2.9, 2.9, 2.2, 0);
      ellipsoid(0, HEAD_Y - 2.2, 5.4, 3.4, 2.5, 2.3, 0);
      ellipsoid(-7.4, BODY_Y + 2.2, 0.8, 2.4, 4.6, 2.4, 0);
      ellipsoid(7.4, BODY_Y + 2.2, 0.8, 2.4, 4.6, 2.4, 0);
      ellipsoid(-3.6, BODY_Y - 5.6, 3.0, 2.9, 3.0, 4.2, 0);
      ellipsoid(3.6, BODY_Y - 5.6, 3.0, 2.9, 3.0, 4.2, 0);
      ellipsoid(-3.6, BODY_Y - 6.0, 6.4, 2.4, 2.3, 1.3, 0);
      ellipsoid(3.6, BODY_Y - 6.0, 6.4, 2.4, 2.3, 1.3, 0);
    }
  };

  /* 猫：尖耳、窄脸、细身、长尾（站姿） */
  MODELS.cat = {
    name: '猫',
    startSpin: -0.42,
    face: { x: 0, y: 20.0, z: 7.4 },
    faceScale: 0.34,
    build: function () {
      var BODY_Y = 8.0;
      // 身体：竖直的椭圆，比熊瘦
      ellipsoid(0, BODY_Y + 0.5, 0, 4.6, 6.0, 4.2, 0);
      ellipsoid(0, BODY_Y - 4.6, 0.4, 5.2, 3.0, 4.8, 0);
      // 脖子（细一点，猫有脖子）
      ellipsoid(0, 14.4, 0.2, 2.8, 2.2, 2.8, 0);
      // 头：略扁
      ellipsoid(0, 18.8, 0.4, 5.2, 5.0, 4.9, 0);
      // 猫耳：三角锥——底宽、往上逐层收窄。这是和兔子最大的区别。
      for (var e = 0; e < 5; e++) {
        var er = 2.1 - e * 0.38;
        ellipsoid(-3.1, 21.6 + e * 0.85, -0.4, er, 0.85, er * 0.8, 0);
        ellipsoid(3.1, 21.6 + e * 0.85, -0.4, er, 0.85, er * 0.8, 0);
      }
      // 口鼻：小巧
      ellipsoid(0, 17.2, 4.4, 2.2, 1.5, 1.5, 0);
      // 前腿：细长，站立
      ellipsoid(-2.8, 3.8, 3.0, 1.6, 4.6, 1.6, 0);
      ellipsoid(2.8, 3.8, 3.0, 1.6, 4.6, 1.6, 0);
      // 后腿
      ellipsoid(-3.2, 3.2, -1.4, 1.9, 3.4, 2.4, 0);
      ellipsoid(3.2, 3.2, -1.4, 1.9, 3.4, 2.4, 0);
      // 尾巴：连续管，从屁股后方伸出并向上卷
      tube([
        [-1.6, 3.2, -5.0],
        [-3.4, 5.4, -7.0],
        [-4.2, 8.4, -7.4],
        [-3.6, 11.4, -6.6],
        [-2.2, 13.6, -5.6]
      ], [1.6, 1.45, 1.3, 1.15, 0.95], 0.4);
    }
  };

  /* 兔子：长耳、圆身、球形短尾 */
  MODELS.rabbit = {
    name: '兔子',
    face: { x: 0, y: 19.0, z: 6.8 },
    faceScale: 0.33,
    build: function () {
      var BODY_Y = 8.5;
      // 身体：矮圆的球
      ellipsoid(0, BODY_Y, 0, 6.0, 6.2, 5.4, 0);
      // 头
      ellipsoid(0, 17.6, 0.6, 5.0, 4.6, 4.8, 0);
      // 长耳：明显高出头顶
      ellipsoid(-2.4, 25.0, -0.6, 1.7, 5.2, 1.5, 0);
      ellipsoid(2.4, 25.0, -0.6, 1.7, 5.2, 1.5, 0);
      // 口鼻
      ellipsoid(0, 16.0, 4.4, 2.8, 2.0, 1.8, 0);
      // 前爪：抱在胸前
      ellipsoid(-3.4, 10.0, 4.4, 1.8, 2.4, 1.8, 0);
      ellipsoid(3.4, 10.0, 4.4, 1.8, 2.4, 1.8, 0);
      // 后脚掌：贴着身体，别飘出去
      ellipsoid(-3.0, 1.8, 3.6, 2.2, 1.7, 2.4, 0);
      ellipsoid(3.0, 1.8, 3.6, 2.2, 1.7, 2.4, 0);
      // 球尾
      ellipsoid(0, 6.0, -5.8, 2.2, 2.2, 2.0, 0);
    }
  };

  /* 恐龙：长尾、背刺、粗腿、大嘴 */
  MODELS.dino = {
    name: '恐龙',
    startSpin: -1.15,
    face: { x: 0, y: 17.0, z: 9.0 },
    faceScale: 0.32,
    build: function () {
      // 躯干：横向的蛋形，后半部要够长
      ellipsoid(0, 11.0, 0, 6.4, 6.0, 8.6, 0);
      // 臀部：把躯干和尾巴之间的过渡填实
      ellipsoid(0, 9.6, -5.6, 4.4, 4.4, 4.0, 0);
      // 头：向前伸
      ellipsoid(0, 18.4, 4.6, 4.8, 4.2, 5.0, 0);
      // 吻部：向前突出
      ellipsoid(0, 16.6, 10.0, 3.4, 2.6, 2.6, 0);
      // 粗腿
      ellipsoid(-4.2, 3.4, 1.0, 3.0, 3.6, 3.4, 0);
      ellipsoid(4.2, 3.4, 1.0, 3.0, 3.6, 3.4, 0);
      // 脚掌
      ellipsoid(-4.2, 1.2, 4.2, 3.0, 1.5, 3.6, 0);
      ellipsoid(4.2, 1.2, 4.2, 3.0, 1.5, 3.6, 0);
      // 小前肢
      ellipsoid(-4.6, 12.0, 5.4, 1.4, 2.6, 1.4, 0);
      ellipsoid(4.6, 12.0, 5.4, 1.4, 2.6, 1.4, 0);
      // 长尾：起点埋进臀部，先垂下去再高高翘起 —— 恐龙最典型的轮廓
      tube([
        [0, 9.5, -5.0],
        [0, 8.0, -8.0],
        [0, 6.6, -10.4],
        [0, 6.8, -12.4],
        [0, 9.2, -13.6],
        [0, 12.6, -13.8],
        [0, 16.0, -13.0]
      ], [3.2, 2.8, 2.3, 1.9, 1.55, 1.2, 0.9], 0.32);
      // 背刺：从颈后一路排到尾巴根部，做得高一些才看得见
      for (var sp = 0; sp < 9; sp++) {
        var ky = sp / 8;
        var spikeH = 2.2 + Math.sin(ky * Math.PI) * 1.9;
        ellipsoid(0,
          15.4 + Math.sin(ky * Math.PI) * 3.6 - ky * 2.0,
          -1.4 + ky * 5.4,
          0.9, spikeH, 1.1, 0);
      }
    }
  };

  /* 选模型：URL ?m=cat 可切换，默认泰迪 */
  var MODEL_KEYS = Object.keys(MODELS);
  var activeKey = 'teddy';
  try {
    var probe = (window.location.search || '') + (window.location.hash || '');
    var qs = probe.match(/m=([a-z]+)/);
    if (qs && MODELS[qs[1]]) activeKey = qs[1];
  } catch (e) { /* ignore */ }
  var ACTIVE_MODEL = MODELS[activeKey];

  ACTIVE_MODEL.build();

  // 脸片锚点（在模型局部坐标里，口鼻前方）
  var FACE_ANCHOR = ACTIVE_MODEL.face;

  /* 材质设计：
     整只泰迪是毛绒（fur）。挖到一定深度后，露出的体素自动变成棉絮（cotton），
     给人「掏空了」的感觉——但这层变化发生在「被打穿之后」，不是一开始就预分好。
     这样初始形态是一只完整的棕熊，而不是一只白熊。
     五官（缝线）保持不变。 */
  var SHALLOW = {};   // 记录每个体素的"埋深"，用于判断拆开后是否该变成棉絮
  (function computeBurial() {
    var occupied = {};
    for (var i = 0; i < voxelList.length; i++) {
      var v = voxelList[i];
      occupied[v.x + ',' + v.y + ',' + v.z] = v;
    }
    var dist = {};
    var queue = [];
    var lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (var j = 0; j < voxelList.length; j++) {
      var w = voxelList[j];
      if (w.x < lo[0]) lo[0] = w.x; if (w.x > hi[0]) hi[0] = w.x;
      if (w.y < lo[1]) lo[1] = w.y; if (w.y > hi[1]) hi[1] = w.y;
      if (w.z < lo[2]) lo[2] = w.z; if (w.z > hi[2]) hi[2] = w.z;
    }
    var dirs = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
    for (var x = lo[0]-1; x <= hi[0]+1; x++)
      for (var y = lo[1]-1; y <= hi[1]+1; y++)
        for (var z = lo[2]-1; z <= hi[2]+1; z++) {
          var edge = (x===lo[0]-1||x===hi[0]+1||y===lo[1]-1||y===hi[1]+1||z===lo[2]-1||z===hi[2]+1);
          if (!edge) continue;
          var kk = x+','+y+','+z;
          if (occupied[kk] || dist[kk] !== undefined) continue;
          dist[kk] = 0;
          queue.push([x,y,z]);
        }
    var head = 0;
    while (head < queue.length) {
      var cur = queue[head++];
      var cd = dist[cur[0]+','+cur[1]+','+cur[2]];
      for (var d = 0; d < 6; d++) {
        var nx = cur[0]+dirs[d][0], ny = cur[1]+dirs[d][1], nz = cur[2]+dirs[d][2];
        if (nx < lo[0]-2 || nx > hi[0]+2 || ny < lo[1]-2 || ny > hi[1]+2 || nz < lo[2]-2 || nz > hi[2]+2) continue;
        var nk = nx+','+ny+','+nz;
        if (dist[nk] !== undefined) continue;
        dist[nk] = cd + 1;
        queue.push([nx,ny,nz]);
      }
    }
    for (var q = 0; q < voxelList.length; q++) {
      var vox = voxelList[q];
      var dq = dist[vox.x+','+vox.y+','+vox.z];
      SHALLOW[vox.x+','+vox.y+','+vox.z] = dq === undefined ? 0 : dq;
    }
  })();

  /* 补丁上色：用 3D Voronoi 把整只熊切成一块块补丁。
     每个体素归属最近的种子点，同一种子 = 同色 = 一块补丁。
     这样"同色连通消除"才有意义：每炮吃掉一整块，而不是一片像素。 */
  (function paintPatches() {
    var lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (var i = 0; i < voxelList.length; i++) {
      var v = voxelList[i];
      if (v.x < lo[0]) lo[0] = v.x; if (v.x > hi[0]) hi[0] = v.x;
      if (v.y < lo[1]) lo[1] = v.y; if (v.y > hi[1]) hi[1] = v.y;
      if (v.z < lo[2]) lo[2] = v.z; if (v.z > hi[2]) hi[2] = v.z;
    }
    var spanX = hi[0] - lo[0], spanY = hi[1] - lo[1], spanZ = hi[2] - lo[2];

    /* 种子点：用「抖动网格」而不是纯随机。
       纯随机会出现巨大的补丁和针尖大小的补丁，让每炮的消除量忽大忽小。
       抖动网格保证每块补丁尺寸接近，一炮的收益才稳定。 */
    var SEED_COUNT = 18;
    var seeds = [];
    var rnd = mulberry32(90210);

    /* 只在「靠近表面」的体素里放种子。
       否则某块补丁整个埋在内部，它的颜色永远打不到，玩家会卡死。 */
    var surfaceVoxels = [];
    var occupiedAll = {};
    for (var sv = 0; sv < voxelList.length; sv++) {
      occupiedAll[voxelList[sv].x + ',' + voxelList[sv].y + ',' + voxelList[sv].z] = voxelList[sv];
    }
    for (var sv2 = 0; sv2 < voxelList.length; sv2++) {
      var voxS = voxelList[sv2];
      var openCnt = 0;
      for (var dd = 0; dd < 6; dd++) {
        var dv = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]][dd];
        if (!occupiedAll[(voxS.x + dv[0]) + ',' + (voxS.y + dv[1]) + ',' + (voxS.z + dv[2])]) openCnt++;
      }
      if (openCnt > 0) surfaceVoxels.push(voxS);
    }
    // 按体积开立方估算每轴的分格数
    var vol = Math.max(1, (spanX + 1) * (spanY + 1) * (spanZ + 1));
    var perAxis = Math.max(2, Math.round(Math.cbrt(SEED_COUNT)));
    var stepX = (spanX + 1) / perAxis, stepY = (spanY + 1) / perAxis, stepZ = (spanZ + 1) / perAxis;
    // 贪心最远点采样：每次挑一个离已选种子最远的表层体素，补丁才均匀
    seeds.push({ x: surfaceVoxels[0].x, y: surfaceVoxels[0].y, z: surfaceVoxels[0].z, color: -1 });
    while (seeds.length < SEED_COUNT && seeds.length < surfaceVoxels.length) {
      var pick = null, pickD = -1;
      for (var sp = 0; sp < surfaceVoxels.length; sp += 3) {   // 抽样加速
        var cand = surfaceVoxels[sp];
        var minD = 1e9;
        for (var sq = 0; sq < seeds.length; sq++) {
          var ddx1 = cand.x - seeds[sq].x, ddy1 = cand.y - seeds[sq].y, ddz1 = cand.z - seeds[sq].z;
          var d1 = ddx1 * ddx1 + ddy1 * ddy1 * 0.7 + ddz1 * ddz1;
          if (d1 < minD) minD = d1;
        }
        if (minD > pickD) { pickD = minD; pick = cand; }
      }
      if (!pick) break;
      seeds.push({ x: pick.x, y: pick.y, z: pick.z, color: -1 });
    }
    /* 上色：目标配额 + 邻接惩罚。
       只用"邻居最少"的贪心会让欠用的颜色永远欠用，最后一种色吃掉一大半。
       所以同时考虑「离目标配额还差多少」和「和邻居撞不撞色」。 */
    var total2 = seeds.length;
    var quota = PATCH_COLORS.map(function () { return total2 / PATCH_COLORS.length; });
    var used = PATCH_COLORS.map(function () { return 0; });
    for (var ci = 0; ci < seeds.length; ci++) {
      var clashes = [0, 0, 0, 0, 0];
      for (var cj = 0; cj < ci; cj++) {
        var ddx0 = seeds[ci].x - seeds[cj].x, ddy0 = seeds[ci].y - seeds[cj].y, ddz0 = seeds[ci].z - seeds[cj].z;
        var near = ddx0 * ddx0 + ddy0 * ddy0 + ddz0 * ddz0;
        if (near < stepX * stepX * 2.2) clashes[seeds[cj].color]++;
      }
      var bestC = 0, bestCost = 1e9;
      for (var k2 = 0; k2 < PATCH_COLORS.length; k2++) {
        // 越超额越贵；和邻居撞色也贵
        var over = used[k2] - quota[k2];
        var cost = over * 3.0 + clashes[k2] * 1.8;
        if (cost < bestCost) { bestCost = cost; bestC = k2; }
      }
      seeds[ci].color = bestC;
      used[bestC]++;
    }
    if (window.console && console.log) {
      console.log('[teddy] patch colors', used.join('/'), 'of', total2);
    }
    // 让相邻种子尽量不同色，避免同色补丁连成一大片
    for (var a = 0; a < seeds.length; a++) {
      for (var b = 0; b < a; b++) {
        var dx2 = seeds[a].x - seeds[b].x, dy2 = seeds[a].y - seeds[b].y, dz2 = seeds[a].z - seeds[b].z;
        if (dx2 * dx2 + dy2 * dy2 + dz2 * dz2 < 64 && seeds[a].color === seeds[b].color) {
          seeds[a].color = (seeds[a].color + 2) % PATCH_COLORS.length;
        }
      }
    }

    for (var k = 0; k < voxelList.length; k++) {
      var vox = voxelList[k];
      var bestD = 1e9, bestSeed = null;
      for (var t = 0; t < seeds.length; t++) {
        var ddx = vox.x - seeds[t].x, ddy = vox.y - seeds[t].y, ddz = vox.z - seeds[t].z;
        // y 权重放大：让补丁更像横向的"块"，而不是竖条
        var dd = ddx * ddx + ddy * ddy * 0.6 + ddz * ddz;
        if (dd < bestD) { bestD = dd; bestSeed = seeds[t]; }
      }
      vox.m = bestSeed.color;
      vox.m0 = bestSeed.color;
    }
  })();

  // 临时统计（构建时确认材质分布）  // 临时统计（构建时确认材质分布）
  (function countMats() {
    var c = [0, 0, 0];
    for (var i = 0; i < voxelList.length; i++) c[voxelList[i].m]++;
    if (window.console && console.log) console.log('[teddy] voxels', voxelList.length, 'fur', c[0], 'cotton', c[1], 'stitch', c[2]);
  })();

  /* 居中 + 缩放到合适大小 */
  var minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, minZ = 1e9, maxZ = -1e9;
  for (var vi = 0; vi < voxelList.length; vi++) {
    var vv = voxelList[vi];
    if (vv.x < minX) minX = vv.x; if (vv.x > maxX) maxX = vv.x;
    if (vv.y < minY) minY = vv.y; if (vv.y > maxY) maxY = vv.y;
    if (vv.z < minZ) minZ = vv.z; if (vv.z > maxZ) maxZ = vv.z;
  }
  var cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  var S = R.voxelSize;

  /* 世界坐标下的半格边界，用于遮挡判定 */
  function worldPos(v) {
    return new THREE.Vector3((v.x - cx) * S, (v.y - minY) * S + S * 0.5, (v.z - cz) * S);
  }
  // 每个体素在格空间的占位，用于六邻居判定
  var ALIVE = {};
  function key(x, y, z) { return x + ',' + y + ',' + z; }
  function rebuildAlive() {
    ALIVE = {};
    for (var i = 0; i < voxelList.length; i++) {
      var v = voxelList[i];
      if (v.alive) ALIVE[key(v.x, v.y, v.z)] = v;
    }
  }
  rebuildAlive();

  var FACE_DIRS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

  /* 6.5 脸片 —— 程序化画一张透明贴图，贴在口鼻前方。
     体素粒度不足以表达眼睛/鼻子/嘴的细节，用贴片反而更干净，
     而且能随模型一起转（作为子对象）。 */
  function buildFaceTexture() {
    var W = 512, H = 512;
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    var g = c.getContext('2d');
    g.clearRect(0, 0, W, H);

    var ink = '#241a14';
    // 眼睛
    function eye(cx, cy, r) {
      g.beginPath();
      g.ellipse(cx, cy, r * 0.86, r, 0, 0, Math.PI * 2);
      g.fillStyle = ink;
      g.fill();
      // 高光
      g.beginPath();
      g.arc(cx - r * 0.28, cy - r * 0.34, r * 0.3, 0, Math.PI * 2);
      g.fillStyle = 'rgba(255,255,255,0.88)';
      g.fill();
    }
    eye(168, 190, 46);
    eye(344, 190, 46);

    // 鼻子（倒三角 + 圆角）
    g.beginPath();
    g.moveTo(256, 300);
    g.bezierCurveTo(292, 292, 300, 268, 296, 250);
    g.bezierCurveTo(292, 232, 220, 232, 216, 250);
    g.bezierCurveTo(212, 268, 220, 292, 256, 300);
    g.closePath();
    g.fillStyle = ink;
    g.fill();
    // 鼻子高光
    g.beginPath();
    g.ellipse(240, 250, 20, 12, -0.35, 0, Math.PI * 2);
    g.fillStyle = 'rgba(255,255,255,0.35)';
    g.fill();

    // 嘴：鼻下竖线 + 两撇
    g.strokeStyle = ink;
    g.lineWidth = 13;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(256, 302);
    g.lineTo(256, 340);
    g.stroke();
    // 微笑：两端向上扬
    g.beginPath();
    g.moveTo(256, 344);
    g.quadraticCurveTo(222, 366, 198, 340);
    g.stroke();
    g.beginPath();
    g.moveTo(256, 344);
    g.quadraticCurveTo(290, 366, 314, 340);
    g.stroke();

    var tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  /* 7. 体素渲染 —— 用 InstancedMesh：一次 draw call 画完整只熊。
     每个体素只保留「实例下标 + 变换」，飞行/消失都靠重写矩阵。
     这让我们能把体素数量提到 3000+ 而不掉帧。 */
  var voxelGroup = new THREE.Group();
  scene.add(voxelGroup);
  var BOXGEO = new THREE.BoxGeometry(S * 0.92, S * 0.92, S * 0.92);
  var MATS = MATERIALS.map(function (m) {
    return new THREE.MeshLambertMaterial({ color: m.color });
  });
  // 每种材质一个 InstancedMesh
  var INSTANCES = MATERIALS.map(function (mat) {
    var capacity = voxelList.length + 8;
    var im = new THREE.InstancedMesh(BOXGEO, MATS[MATERIALS.indexOf(mat)], capacity);
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    im.castShadow = true;
    im.receiveShadow = true;
    im.frustumCulled = false;
    im.count = 0;
    voxelGroup.add(im);      // 必须挂在 voxelGroup 下，旋转才会带着整只熊转
    return im;
  });

  for (var i = 0; i < voxelList.length; i++) {
    var v = voxelList[i];
    v.home = worldPos(v);
    v.mesh = null;          // 没有独立 mesh 了
    v.inst = -1;            // 分配到的实例下标
    v.scale = 1;
    v.quat = null;
    v.offset = new THREE.Vector3();
  }

  /* 把体素列表刷进 InstancedMesh。每帧或每次结构变化后调用。 */
  var _m4 = new THREE.Matrix4();
  var _q = new THREE.Quaternion();
  var _v3 = new THREE.Vector3();
  var _sc = new THREE.Vector3();
  function rebuildInstances() {
    var counts = MATERIALS.map(function () { return 0; });
    for (var k = 0; k < voxelList.length; k++) {
      var vox = voxelList[k];
      if (!vox.alive) { vox.inst = -1; continue; }
      var bucket = counts[vox.m]++;
      var im = INSTANCES[vox.m];
      _v3.copy(vox.home).add(vox.offset);
      _q.identity();
      if (vox.quat) _q.copy(vox.quat);
      var sc = vox.scale === undefined ? 1 : vox.scale;
      _sc.set(sc, sc, sc);
      _m4.compose(_v3, _q, _sc);
      im.setMatrixAt(bucket, _m4);
      if (im.instanceColor) im.setColorAt(bucket, MATS[vox.m].color);
      vox.inst = bucket;
    }
    for (var b = 0; b < INSTANCES.length; b++) { INSTANCES[b].count = counts[b]; INSTANCES[b].instanceMatrix.needsUpdate = true; }
  }
  rebuildInstances();

  /* 脸片：不挂在旋转组里，始终朝向相机贴在模型正前方 */
  var FACE_TEX = buildFaceTexture();
  var faceDecal = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ map: FACE_TEX, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide })
  );
  faceDecal.renderOrder = 999;
  var modelW0 = Math.max(maxX - minX + 1, maxZ - minZ + 1) * S;
  var FACE_SIZE = modelW0 * (ACTIVE_MODEL.faceScale || 0.36);
  var FACE_Y = (FACE_ANCHOR.y - minY) * S + S * 0.5;
  var FACE_Z = modelW0 * 0.30;
  faceDecal.scale.set(FACE_SIZE, FACE_SIZE, 1);
  faceDecal.position.set(0, FACE_Y, FACE_Z);
  scene.add(faceDecal);

  /* 8. 三件仪器（DOM） */
  var FONT = 'font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;';
  var hud = document.createElement('div');
  hud.style.cssText = 'position:fixed;inset:0;pointer-events:none;user-select:none;color:#fff;' + FONT;
  document.body.appendChild(hud);

  // 版本水印：很淡，只在排查时有用
  var BUILD_TAG = 'v6';
  var tagEl = document.createElement('div');
  tagEl.style.cssText = 'position:absolute;right:1.4vmin;bottom:calc(0.6vmin + env(safe-area-inset-bottom,0px));'
    + 'font-size:9px;opacity:.22;letter-spacing:.1em;pointer-events:none';
  tagEl.textContent = BUILD_TAG;
  hud.appendChild(tagEl);

  var titleEl = document.createElement('div');
  titleEl.style.cssText = 'position:absolute;left:0;right:0;top:3.2vmin;text-align:center;'
    + 'font-size:clamp(11px,1.7vmin,15px);letter-spacing:.36em;opacity:.55;font-weight:600;'
    + 'text-transform:uppercase;padding-left:.34em;white-space:nowrap';
  titleEl.textContent = (ACTIVE_MODEL.name + ' · DECONSTRUCT').toUpperCase();
  hud.appendChild(titleEl);

  // 进度：剩余体素
  var progressWrap = document.createElement('div');
  progressWrap.style.cssText = 'position:absolute;left:50%;top:calc(3.2vmin + 3.4em);transform:translateX(-50%);width:min(54vw,420px)';
  hud.appendChild(progressWrap);
  var progressBar = document.createElement('div');
  progressBar.style.cssText = 'height:4px;border-radius:2px;background:rgba(255,255,255,.14);overflow:hidden';
  progressWrap.appendChild(progressBar);
  var progressFill = document.createElement('div');
  progressFill.style.cssText = 'height:100%;width:0%;border-radius:2px;background:linear-gradient(90deg,#ffb765,#ffe3b0);transition:width .35s ease';
  progressBar.appendChild(progressFill);

  // 底部仪器条
  var dock = document.createElement('div');
  dock.style.cssText = 'position:absolute;left:50%;bottom:calc(7vmin + env(safe-area-inset-bottom,0px));transform:translateX(-50%);'
    + 'display:flex;gap:clamp(10px,2.4vmin,20px);pointer-events:auto;align-items:flex-end';
  hud.appendChild(dock);

  /* 底部发射器：五个同色方块。
     做成和熊身上方块一样的方形 + 一样的面色，
     玩家一眼就知道"这个色块打熊身上的同色块"，不需要任何文字解释。 */
  var toolEls = [];
  var blockSide = 'clamp(62px,15.4vmin,118px)';
  PATCH_COLORS.forEach(function (spec, index) {
    var btn = document.createElement('button');
    btn.style.cssText = 'position:relative;width:' + blockSide + ';height:' + blockSide + ';'
      // 方形 = 和体素同形状；圆角只留一点点，保留"积木"感
      + 'border-radius:9%;cursor:pointer;'
      // 用两个方向的面做明暗，模拟体素的顶面/正面
      // 顶面只占顶部 22%，其余是正面本色 —— 更像一块斜放的体素
      + 'background:linear-gradient(170deg,'
      + 'rgba(255,255,255,.42) 0%,rgba(255,255,255,.16) 22%,'
      + spec.color + ' 22.5%,' + spec.color + ' 100%);'
      + 'border:2px solid rgba(0,0,0,.35);'
      + 'outline:2px solid rgba(255,255,255,.16);outline-offset:-4px;'
      + 'color:#fff;font-family:inherit;'
      + 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;'
      + 'box-shadow:0 8px 20px rgba(0,0,0,.55),inset 0 3px 0 rgba(255,255,255,.30),'
      + 'inset -3px -3px 0 rgba(0,0,0,.22);'
      + 'transition:transform .12s ease,box-shadow .18s ease,opacity .2s ease,filter .2s ease;'
      + 'padding:0;-webkit-tap-highlight-color:transparent;font-size:clamp(12px,3vmin,22px)';
    btn.type = 'button';

    // 剩余数量：压在方块中心，像体素上的"面"
    var count = document.createElement('div');
    count.style.cssText = 'font-size:1.05em;font-weight:900;line-height:1;color:#fff;'
      + 'text-shadow:0 2px 4px rgba(0,0,0,.75),0 0 8px rgba(0,0,0,.4);font-variant-numeric:tabular-nums';
    btn.appendChild(count);

    btn.addEventListener('pointerdown', function (event) {
      event.preventDefault();
      event.stopPropagation();
      useTool(index);
    });
    dock.appendChild(btn);
    toolEls.push({ btn: btn, count: count, spec: spec, index: index });
  });

  // 底部提示
  var hintEl = document.createElement('div');
  hintEl.style.cssText = 'position:absolute;left:50%;bottom:calc(1.1vmin + env(safe-area-inset-bottom,0px));transform:translateX(-50%);'
    + 'font-size:clamp(11px,1.6vmin,14px);opacity:.45;letter-spacing:.08em;white-space:nowrap';
  hintEl.textContent = '拖动模型旋转   ·   点颜色开炮';
  hud.appendChild(hintEl);

  /* 模型切换器：左下角一排小圆点。纯粹用于验证产能，不算正式 UI。 */
  var picker = document.createElement('div');
  picker.style.cssText = 'position:absolute;left:2vmin;bottom:calc(1.1vmin + env(safe-area-inset-bottom,0px));'
    + 'display:flex;gap:7px;pointer-events:auto;align-items:center';
  hud.appendChild(picker);
  MODEL_KEYS.forEach(function (key) {
    var dot = document.createElement('button');
    var on = key === activeKey;
    dot.type = 'button';
    dot.title = MODELS[key].name;
    dot.style.cssText = 'width:11px;height:11px;border-radius:50%;padding:0;cursor:pointer;'
      + 'border:1px solid rgba(255,255,255,' + (on ? '.85' : '.35') + ');'
      + 'background:' + (on ? '#ffc46b' : 'rgba(255,255,255,.18)') + ';'
      + '-webkit-tap-highlight-color:transparent';
    dot.addEventListener('pointerdown', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      // 切换模型就是重载页面：最简单、最不容易出错
      var base = window.location.href.split('#')[0].split('?')[0];
      window.location.href = (key === 'teddy') ? base : base + '?m=' + key;
    });
    picker.appendChild(dot);
  });

  // 结算卡
  var card = document.createElement('div');
  card.style.cssText = 'position:absolute;left:50%;bottom:calc(3vmin + env(safe-area-inset-bottom,0px));transform:translateX(-50%) scale(.94);text-align:center;'
    + 'width:min(84vw,400px);padding:1.25em 1.1em;border-radius:22px;background:rgba(18,14,12,.9);'
    + 'border:1px solid rgba(255,200,130,.28);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);'
    + 'box-shadow:0 20px 60px rgba(0,0,0,.6);opacity:0;pointer-events:none;transition:opacity .36s ease,transform .36s ease';
  hud.appendChild(card);
  var cardTitle = document.createElement('div');
  cardTitle.style.cssText = 'font-size:1.42em;font-weight:800;color:#ffe2b0;letter-spacing:.04em;line-height:1.2';
  card.appendChild(cardTitle);
  var cardBody = document.createElement('div');
  cardBody.style.cssText = 'margin-top:.72em;opacity:.86;line-height:1.7;font-size:.86em';
  card.appendChild(cardBody);
  var cardButton = document.createElement('button');
  cardButton.type = 'button';
  cardButton.style.cssText = 'margin-top:1em;padding:.62em 1.9em;border-radius:999px;border:1px solid rgba(255,210,150,.45);'
    + 'background:linear-gradient(180deg,rgba(255,196,110,.94),rgba(230,150,60,.94));color:#26180c;font-weight:800;'
    + 'font-size:.92em;font-family:inherit;cursor:pointer;letter-spacing:.06em;box-shadow:0 8px 22px rgba(255,170,70,.3)';
  cardButton.textContent = '再来一只';
  cardButton.addEventListener('pointerdown', function (event) {
    event.preventDefault();
    event.stopPropagation();
    restart();
  });
  card.appendChild(cardButton);

  /* 9. 状态 */
  var phase = 'title';
  var chargeTimer = 0;
  var total = voxelList.length;
  var remaining = total;
  var score = 0;
  var streak = 0;
  var bestStreak = 0;
  var shots = 0;
  var elapsed = 0;
  var fps = 60;
  // 初始朝向：靠侧面/背面特征识别的模型（恐龙、猫）先转开一点
  var spin = (ACTIVE_MODEL.startSpin || 0), spinVel = 0, autoSpinPhase = 0;
  // 一炮最多消多少粒：按模型总粒数的 8% 自适应。
  // 太大会让模型两炮就散架（实测 360 粒时第三炮后只剩碎片）；
  // 太小又会让"打最大块"失去意义。
  var CLUSTER_CAP = Math.max(110, Math.round(voxelList.length * 0.11));
  var structureVersion = 0;   // 每次有体素消失 +1，用于让连通块分析缓存失效
  var dragging = false, dragStartX = 0, dragLastX = 0, dragMoved = 0, spinAtDrag = 0;
  var lastHitAt = 0;
  var bursts = [];   // 飞散的碎片
  var screenShake = 0;
  var flashAmount = 0;
  var lastHitPos = new THREE.Vector3();

  function remainingOf(m) {
    var n = 0;
    for (var i = 0; i < voxelList.length; i++) if (voxelList[i].alive && voxelList[i].m === m) n++;
    return n;
  }
  var initialOf = PATCH_COLORS.map(function (c, i) { return remainingOf(i); });

  function setPhase(next) {
    phase = next;
    applyDockVisibility();
    if (next === 'playing') {
      card.style.opacity = '0';
      card.style.pointerEvents = 'none';
      card.style.transform = 'translateX(-50%) scale(.94)';
    } else if (next === 'done') {
      var secs = Math.max(0, Math.round(elapsed));
      var timeText = Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
      // 按"平均每次打掉多少粒"给评价：数值来自每炮的连通块大小
      var perShot = shots > 0 ? Math.round(total / shots) : 0;
      var grade = perShot >= 320 ? '一气呵成' : (perShot >= 190 ? '拆得干净' : '解构完成');
      cardTitle.textContent = grade;
      cardBody.innerHTML = '用时 <b>' + timeText + '</b> · 出手 <b>' + shots + '</b> 次<br>'
        + '平均每炮 <b>' + perShot + '</b> 粒';
      cardButton.textContent = '再来一只';
      card.style.opacity = '1';
      card.style.pointerEvents = 'auto';
      card.style.transform = 'translateX(-50%) scale(1)';
    }
    post({ type: 'state', phase: phase, score: score });
  }

  function restart() {
    for (var i = 0; i < voxelList.length; i++) {
      var v = voxelList[i];
      v.alive = true;
      v.fade = 0;
      v.m = v.m0;
      v.scale = 1;
      v.quat = null;
      v.offset.set(0, 0, 0);
    }
    bursts.length = 0;
    pendingBlasts.length = 0;
    collapsing = false;
    collapseQueue.length = 0;
    structureVersion++;
    for (var pi2 = projectiles.length - 1; pi2 >= 0; pi2--) {
      var pp = projectiles[pi2];
      if (pp.mesh) { scene.remove(pp.mesh); pp.mesh.material.dispose(); }
      if (pp.trail) for (var pt = 0; pt < pp.trail.length; pt++) {
        scene.remove(pp.trail[pt].mesh);
        pp.trail[pt].mesh.material.dispose();
      }
    }
    projectiles.length = 0;
    rebuildAlive();
    remaining = total;
    score = 0;
    streak = 0;
    bestStreak = 0;
    shots = 0;
    elapsed = 0;
    spin = (ACTIVE_MODEL.startSpin || 0);
    spinVel = 0;
    setPhase('playing');
    blip(430, 0.16, 'triangle', 0.06, 640);
  }

  /* 10. 拆解 */
  /** 成块取 n 个：从表面随机选种子，沿邻接关系向四周扩散，
   *  咬出一整块凹坑，而不是把整只熊均匀磨成刺球。轮廓才保得住。 */
  /** 同色连通块：从种子出发，收集所有 6-邻接且同色的体素。
   *  这是玩法的核心规则 —— 一炮吃掉"挨在一起的同色"。
   *
   *  但有一个上限：不能一炮把整根色带抽走。
   *  否则模型会直接裂成几根柱子，看不出是只熊了。
   *  所以按「从种子往外扩散的步数」截断，只吃掉局部的一团。 */
  /** 收集种子的整个同色连通块。
   *  规则是"打最大的一片"，所以这里必须吃掉整块，不能再加深度限制 ——
   *  加限制会让大片只掉一个角，和玩家的预期不符。
   *  上限只作为保护：防止单块过大时一炮抽走半只模型。 */
  function sameColorCluster(seed, limit) {
    var cap = limit || 99999;
    var out = [seed];
    var seen = {};
    seen[key(seed.x, seed.y, seed.z)] = true;
    var queue = [seed];
    while (queue.length && out.length < cap) {
      var cur = queue.shift();
      for (var d = 0; d < FACE_DIRS.length; d++) {
        var dir = FACE_DIRS[d];
        var nk = key(cur.x + dir[0], cur.y + dir[1], cur.z + dir[2]);
        if (seen[nk]) continue;
        var nb = ALIVE[nk];
        if (!nb || nb.m !== seed.m) continue;
        seen[nk] = true;
        out.push(nb);
        queue.push(nb);
        if (out.length >= cap) break;
      }
    }
    return out;
  }

  /** 选一个种子：优先取"当前最暴露"的同色体素，
   *  这样炮火打在最外层，视觉上是把表层一块块剥掉。 */
  /* 把模型局部坐标换算成"它现在真正在的世界位置"。
     模型一直在自转（voxelGroup.rotation.y）并且上下浮动，
     如果不做这步，炮弹会飞向"模型没转时那个色块所在的位置"，
     结果落在空处或者别的颜色上 —— 这就是"没瞄准"的根因。 */
  var UP_AXIS = new THREE.Vector3(0, 1, 0);
  var _tmpVec = new THREE.Vector3();
  function localToWorld(local) {
    _tmpVec.copy(local);
    _tmpVec.applyAxisAngle(UP_AXIS, spin);
    _tmpVec.y += voxelGroup.position.y;
    return _tmpVec.clone();
  }

  /* 选出这一炮该打哪里。
     规则：**优先打当前最大的那片同色区域**。
     先把该颜色所有存活体素做连通分量分析，挑体素最多的一块，
     再在块内选一格作为命中点（偏向外侧、朝向观众的，保证看得见）。

     之前的做法是"扫一遍、按暴露面打分取第一个"，本质是从上往下找，
     会把一炮浪费在边缘的小碎块上 —— 明明旁边有一大片同色却不去打。 */
  function pickSeedOf(color) {
    // 不做缓存：规则是随机挑块，缓存会让同一局面反复打同一块
    var alive = [];
    for (var i = 0; i < voxelList.length; i++) {
      var v = voxelList[i];
      if (v.alive && v.m === color) alive.push(v);
    }
    if (!alive.length) return null;

    // 1) 连通分量：把同色相邻的体素归成一块
    var seen = {};
    var clusters = [];
    for (var a = 0; a < alive.length; a++) {
      var start = alive[a];
      var sk = key(start.x, start.y, start.z);
      if (seen[sk]) continue;
      var members = [];
      var queue = [start];
      seen[sk] = true;
      while (queue.length) {
        var cur = queue.shift();
        members.push(cur);
        for (var d = 0; d < FACE_DIRS.length; d++) {
          var dir = FACE_DIRS[d];
          var nk = key(cur.x + dir[0], cur.y + dir[1], cur.z + dir[2]);
          if (seen[nk]) continue;
          var nb = ALIVE[nk];
          if (!nb || nb.m !== color) continue;
          seen[nk] = true;
          queue.push(nb);
        }
      }
      clusters.push(members);
    }

    /* 2) 随机挑一块。
       规则从"总是打最大块"改成"随机"：
       总打最大块会让模型两炮就塌掉一半（实测第三炮后只剩碎片），
       随机则能把破坏分散开，形体撑得更久，也更有"拆"的手感。

       但纯随机也不行：抽到 10 粒的碎片会让人以为没打中。
       所以只在"够大"的块里随机 —— 至少能吃到 CLUSTER_CAP 的三分之一。 */
    var minUseful = Math.max(30, Math.round(CLUSTER_CAP * 0.4));
    var usable = [];
    for (var cIdx = 0; cIdx < clusters.length; cIdx++) {
      if (clusters[cIdx].length >= minUseful) usable.push(clusters[cIdx]);
    }
    // 全都太小的话，退而求其次选最大的那块，避免一炮落空
    var pool = usable.length ? usable : clusters;
    var biggest = pool[Math.floor(rand() * pool.length)];

    // 3) 在选中的块里挑命中点：暴露面多 + 朝向观众
    var cosA = Math.cos(spin), sinA = Math.sin(spin);
    pickSeedOf.lastCluster = biggest;
    var best = null, bestScore = -1e9;
    for (var m = 0; m < biggest.length; m++) {
      var cand = biggest[m];
      var open = 0;
      for (var d2 = 0; d2 < FACE_DIRS.length; d2++) {
        var dir2 = FACE_DIRS[d2];
        if (!ALIVE[key(cand.x + dir2[0], cand.y + dir2[1], cand.z + dir2[2])]) open++;
      }
      var worldZ = -cand.home.x * sinA + cand.home.z * cosA;
      var score = open * 10 + worldZ * 1.6 - cand.home.y * 0.12;
      if (score > bestScore) { bestScore = score; best = cand; }
    }
    return best;
  }

  // 一炮最多消多少粒：按模型总粒数的 8% 自适应。
// 太大会让模型两炮就散架（实测 360 粒时第三炮后只剩碎片）；
// 太小又会让"打最大块"失去意义。

  /* ── 弹道 ──────────────────────────────────────────────
     爽感的来源不是"点一下就消失"，而是"打出去 → 飞行 → 撞上 → 炸开"。
     这里把一次拆解拆成三步：
        1) 立刻发射（扣充能），弹药从仪器飞到目标点
        2) 命中瞬间：定格、闪、震、冲击波
        3) 体素按「距撞击点的远近」依次崩解，形成一圈扩散的波
     ───────────────────────────────────────────────────── */

  var projectiles = [];
  var blastClock = 0;   // 崩解计时用的独立时钟
  // 弹体也是方块：和按钮、和熊身上的体素同形同色
  var ORB_GEO = new THREE.BoxGeometry(1, 1, 1);
  var ORB_MAT_BASE = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending };

  /** 炮口：屏幕底部仪器位置，换算到世界坐标。
   *  必须放在模型"前面"（z 更大，靠观众一侧），否则弹道会被模型挡住。 */
  function muzzlePosition(toolIndex) {
    var idx = (toolIndex === undefined) ? 1 : toolIndex;
    var spread = MODEL_W * 0.34;                  // 三个仪器横向间距
    var x = (idx - 1) * spread;
    // y 取模型底部附近，z 放到模型外壳之前，保证弹道在表面之上飞过
    return new THREE.Vector3(x, MODEL_H * 0.10, MODEL_W * 0.72);
  }

  function updateProjectiles(dt) {
    for (var i = projectiles.length - 1; i >= 0; i--) {
      var pr = projectiles[i];
      pr.t += dt;
      if (pr.t < 0) continue;              // 还在延迟中

      var k = Math.min(1, pr.t / pr.dur);
      // 二次贝塞尔：从炮口到目标，中间抬高形成抛物线
      var midX = (pr.from.x + pr.to.x) * 0.5;
      var midY = Math.max(pr.from.y, pr.to.y) + pr.arc;
      var midZ = Math.max(pr.from.z, pr.to.z) + 2.4;   // 弧线朝观众方向鼓出
      var inv = 1 - k;
      var px = inv * inv * pr.from.x + 2 * inv * k * midX + k * k * pr.to.x;
      var py = inv * inv * pr.from.y + 2 * inv * k * midY + k * k * pr.to.y;
      var pz = inv * inv * pr.from.z + 2 * inv * k * midZ + k * k * pr.to.z;

      // 拖尾跟随
      for (var ti = pr.trail.length - 1; ti > 0; ti--) {
        pr.trail[ti].pos.copy(pr.trail[ti - 1].pos);
        pr.trail[ti].mesh.position.copy(pr.trail[ti].pos);
        pr.trail[ti].mesh.material.opacity = Math.max(0, (0.5 - ti * 0.052)) * (1 - k * 0.35);
      }
      if (pr.trail.length) {
        pr.trail[0].pos.set(px, py, pz);
        pr.trail[0].mesh.position.copy(pr.trail[0].pos);
      }

      pr.mesh.position.set(px, py, pz);
      pr.mesh.scale.setScalar(0.55 + Math.sin(k * Math.PI) * 0.22);
      pr.mesh.rotation.x += dt * 7;
      pr.mesh.rotation.y += dt * 9;

      if (k >= 1 && !pr.done) {
        pr.done = true;
        onProjectileHit(pr);
      }
      if (k >= 1) {
        // 命中后立即清理
        scene.remove(pr.mesh);
        pr.mesh.material.dispose();
        for (var tj = 0; tj < pr.trail.length; tj++) {
          scene.remove(pr.trail[tj].mesh);
          pr.trail[tj].mesh.material.dispose();
        }
        projectiles.splice(i, 1);
      }
    }
  }

  /* 命中后的连锁：体素按「到撞击点的距离」分批发散，形成一圈波 */
  var pendingBlasts = [];
  function onProjectileHit(pr) {
    var impact = pr.to.clone();
    var tint = pr.mesh.material.color.getHex();

    // 1) 瞬时反馈
    screenShake = Math.max(screenShake, 1.5);
    flashAmount = Math.min(1, flashAmount + 0.95);
    spawnRing(impact, '#' + tint.toString(16).padStart(6, '0'));
    emitSparks(impact, '#' + tint.toString(16).padStart(6, '0'), 70);
    blip(72, 0.42, 'sawtooth', 0.09, 34);     // 低频冲击
    blip(1400, 0.09, 'square', 0.045, 620);   // 高频碎裂
    blip(320, 0.26, 'triangle', 0.07, 120);

    /* 2) 把这一批体素按「到撞击点的距离」分批炸开。
       注意坐标系：impact 是世界坐标，体素的 home 是模型局部坐标。
       必须先各自换算到世界坐标再比距离，否则扩散波的方向是错的。 */
    var batch = pr.targets || [];
    var impactLocal = pr.toLocal || null;   // 撞击点在模型局部坐标里的位置
    batch.sort(function (a, b) {
      var da, db;
      if (impactLocal) {
        da = a.home.distanceToSquared(impactLocal);
        db = b.home.distanceToSquared(impactLocal);
      } else {
        da = db = 0;
      }
      return da - db;
    });
    for (var i = 0; i < batch.length; i++) {
      var dist = impactLocal ? Math.sqrt(batch[i].home.distanceToSquared(impactLocal)) : i * 0.1;
      pendingBlasts.push({
        v: batch[i],
        at: blastClock + Math.min(0.42, dist * 0.020),   // 越远越晚炸 → 扩散波
        fromLocal: impactLocal
      });
    }
    pr.targets = null;
  }

  /* 处理等待中的崩解 */
  function updatePendingBlasts() {
    for (var i = pendingBlasts.length - 1; i >= 0; i--) {
      var pb = pendingBlasts[i];
      if (blastClock < pb.at) continue;
      var v = pb.v;
      if (v.alive) {
        v.alive = false;
        delete ALIVE[key(v.x, v.y, v.z)];
        remaining--;
        structureVersion++;
        // 碎块方向要在世界坐标里算，否则模型一转，飞散方向就乱了
        spawnDebris(v, pb.fromLocal ? localToWorld(pb.fromLocal) : null);
      }
      pendingBlasts.splice(i, 1);
    }
    // 拆到一定程度就进入崩塌收尾（只在没有飞行中/待爆的体素时触发）
    if (!collapsing && phase === 'playing' && remaining > 0 &&
        remaining <= total * COLLAPSE_AT && !pendingBlasts.length && !projectiles.length) {
      beginCollapse();
    }
  }

  /* ── 崩塌收尾 ──────────────────────────────────────────
     拆到只剩两成左右时，如果还让玩家一格一格点，体验就从"拆解"掉到"扫地"。
     所以这里接手：剩下的部分从底部开始连锁崩掉，震屏/闪光/音效逐级推高，
     作为整局的收束。
     ───────────────────────────────────────────────────── */

  var COLLAPSE_AT = (typeof R.collapseAt === 'number') ? R.collapseAt : 0.22;   // 剩余比例低于此值触发
  var collapsing = false;
  var collapseQueue = [];
  var collapseStart = 0;

  function beginCollapse() {
    collapsing = true;
    pendingBlasts.length = 0;
    collapseStart = blastClock;

    // 收集剩余体素：从低到高排，让"底部先塌、上部跟着垮"的观感成立
    var rest = [];
    for (var i = 0; i < voxelList.length; i++) {
      if (voxelList[i].alive) rest.push(voxelList[i]);
    }
    rest.sort(function (a, b) {
      return (a.y + rand() * 2.2) - (b.y + rand() * 2.2);
    });
    collapseQueue = rest;

    // 收尾的开场：重击
    screenShake = Math.max(screenShake, 2.4);
    flashAmount = Math.min(1, flashAmount + 1);
    blip(58, 0.7, 'sawtooth', 0.12, 26);
    blip(320, 0.5, 'triangle', 0.08, 60);
    post({ type: 'state', phase: phase, score: score, collapsing: true });
  }

  function updateCollapse(dt) {
    if (!collapsing) return;
    if (!collapseQueue.length) {
      // 崩完了：给一个短促的停顿再出结算
      if (blastClock - collapseStart > 0.35) {
        collapsing = false;
        blip(660, 0.6, 'triangle', 0.08, 1240);
        setPhase('done');
      }
      return;
    }

    var t = blastClock - collapseStart;
    // 崩解速度随时间加快：先零星掉落，最后整片垮塌
    var rate = 260 + t * 900;
    var budget = Math.max(1, Math.round(rate * dt));
    var killed = 0;
    while (collapseQueue.length && killed < budget) {
      var v = collapseQueue.pop();
      if (!v.alive) continue;
      v.alive = false;
      delete ALIVE[key(v.x, v.y, v.z)];
      remaining--;
      structureVersion++;
      // 从模型中心向外抛，越靠上抛得越狠
      var fromPoint = new THREE.Vector3(0, 0.6, 0);
      spawnDebris(v, fromPoint);
      killed++;
    }

    // 崩塌期间持续震屏 + 零星火花
    screenShake = Math.max(screenShake, 0.9 + Math.min(1.6, t * 1.4));
    if (rand() < 0.35) {
      emitSparks(new THREE.Vector3((rand() - 0.5) * 6, 1 + rand() * 8, (rand() - 0.5) * 5), '#ffc07a', 5);
    }
    if (rand() < 0.12) blip(120 + rand() * 200, 0.14, 'square', 0.03, 70);
  }

  function useTool(m) {
    if (phase !== 'playing' || collapsing) return;
    // 一炮落地前不能再打：节奏来自飞行时间，而不是等充能
    if (projectiles.length > 0) {
      blip(150, 0.1, 'sine', 0.03, 90);
      return;
    }
    // 同色连通消除：找到该颜色最外层的种子，吃掉整块
    var seed = pickSeedOf(m);
    if (!seed) {
      blip(180, 0.12, 'sine', 0.045, 140);
      var el0 = toolEls[m].btn;
      el0.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(0)' }], { duration: 240 });
      return;
    }
    // 用 pickSeedOf 算出的那一块：确保"瞄的是最大块，吃的也是最大块"
    var targets = pickSeedOf.lastCluster ? pickSeedOf.lastCluster.slice(0, CLUSTER_CAP)
                                        : sameColorCluster(seed, CLUSTER_CAP);

    shots++;
    streak++;
    if (streak > bestStreak) bestStreak = streak;
    score += targets.length * 10 + streak * 2;
    lastHitAt = performance.now();

    // 炮口后坐：仪器被弹一下
    recoilTool(m);

    // 命中点：用种子的位置（它就是那个被瞄准的同色格），并换算到当前世界坐标。
    // 之前取整块补丁的几何中心，那个点经常落在空处或别的颜色上。
    var impactLocal = seed.home.clone();              // 模型局部坐标（用于算扩散）
    var impactPoint = localToWorld(seed.home);        // 世界坐标（用于弹道和特效）

    // 在目标格上闪一个框，明确"打的是这一格"
    flashReticle(impactPoint, S * 2.4);

    var proj = {
      mesh: null, trail: [], from: muzzlePosition(m), to: impactPoint.clone(),
      t: 0, dur: 0.52, arc: 3.4, done: false, targets: targets,
      toLocal: impactLocal
    };
    launchOrbReal(proj, MATERIALS[m].color);

    updateDock();
  }

  /* 真正发射（带拖尾），与 launchOrb 合并 */
  function launchOrbReal(pr, tint) {
    // 用 Lambert 而不是 Additive：方块要有明暗面才像一块实体
    var mat = new THREE.MeshLambertMaterial({
      color: tint, emissive: new THREE.Color(tint).multiplyScalar(0.45)
    });
    var orb = new THREE.Mesh(ORB_GEO, mat);
    orb.scale.setScalar(0.55);
    orb.position.copy(pr.from);
    orb.renderOrder = 860;
    orb.material.depthTest = false;
    scene.add(orb);
    pr.mesh = orb;

    // 光晕：让弹体在暗色展厅里"发光"
    var halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: GLOW, color: tint, transparent: true, opacity: 0.95,
      depthWrite: false, blending: THREE.AdditiveBlending
    }));
    halo.scale.set(1.5, 1.5, 1);
    orb.add(halo);

    for (var i = 0; i < 9; i++) {
      var tMat = new THREE.MeshBasicMaterial({
        color: tint, transparent: true, opacity: 0.42, depthWrite: false
      });
      var tOrb = new THREE.Mesh(ORB_GEO, tMat);
      tOrb.scale.setScalar(Math.max(0.05, 0.34 - i * 0.034));
      tOrb.position.copy(pr.from);
      tOrb.renderOrder = 859;
      tMat.depthTest = false;
      scene.add(tOrb);
      pr.trail.push({ mesh: tOrb, pos: pr.from.clone() });
    }
    projectiles.push(pr);
  }

  function recoilTool(m) {
    var el = toolEls[m].btn;
    el.animate([
      { transform: 'scale(1) translateY(0)' },
      { transform: 'scale(0.86) translateY(6px)' },
      { transform: 'scale(1.06) translateY(-3px)' },
      { transform: 'scale(1) translateY(0)' }
    ], { duration: 260, easing: 'ease-out' });
  }

  /* 旧的 launchOrb 不再使用 */
  /* 瞄准框：点击瞬间在目标格上闪一个方框，
     让玩家确认"这一炮瞄的就是这一格"。 */
  var reticle = null;
  function ensureReticle() {
    if (reticle) return reticle;
    var geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
    reticle = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({
      color: '#ffffff', transparent: true, opacity: 1, depthTest: false
    }));
    reticle.renderOrder = 880;
    reticle.visible = false;
    scene.add(reticle);
    return reticle;
  }
  var reticleT = 0, reticleSize = 1;
  function flashReticle(worldPos, size) {
    ensureReticle();
    reticle.position.copy(worldPos);
    reticleSize = size;
    reticleT = 1;
    reticle.visible = true;
  }
  function updateReticle(dt) {
    if (!reticle || reticleT <= 0) return;
    reticleT -= dt * 1.6;
    if (reticleT <= 0) { reticle.visible = false; return; }
    // 略微放大并淡出
    var k = 1 - reticleT;
    var sc = reticleSize * (1.6 - k * 0.5);
    reticle.scale.set(sc, sc, sc);
    reticle.quaternion.copy(camera.quaternion);
    reticle.material.opacity = reticleT * 0.9;
  }

  /* 冲击闪光：不是环，而是一个快速膨胀并淡出的球形辉光。
     比环更"有体积感"，也不会因为几何朝向出错而变成怪东西。 */
  var rings = [];
  var FLASH_TEX = radialTexture([[0, 'rgba(255,255,255,1)'], [0.35, 'rgba(255,225,180,0.7)'], [1, 'rgba(255,180,90,0)']], 128);
  var FLASH_GEO = new THREE.PlaneGeometry(1, 1);
  function spawnRing(pos, tint) {
    var mat = new THREE.MeshBasicMaterial({
      map: FLASH_TEX, color: tint, transparent: true, opacity: 1,
      depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending
    });
    var mesh = new THREE.Mesh(FLASH_GEO, mat);
    mesh.renderOrder = 900;
    mesh.position.copy(pos);
    mesh.scale.setScalar(0.5);
    scene.add(mesh);
    rings.push({ mesh: mesh, t: 0, dur: 0.34 });
  }
  function updateRings(dt) {
    for (var i = rings.length - 1; i >= 0; i--) {
      var r = rings[i];
      r.t += dt;
      var k = r.t / r.dur;
      if (k >= 1) {
        scene.remove(r.mesh);
        r.mesh.material.dispose();
        rings.splice(i, 1);
        continue;
      }
      // 从 0.5 膨胀到约 3.2 世界单位，快速淡出
      var sc = 0.5 + k * 2.7;
      r.mesh.scale.set(sc, sc, 1);
      r.mesh.quaternion.copy(camera.quaternion);
      r.mesh.material.opacity = Math.pow(1 - k, 1.6);
    }
  }

  /* 火花粒子：比碎块更小、更快、更亮，负责"炸开"的瞬时密度。
     用 InstancedMesh 池化，几百个也不掉帧。 */
  var SPARK_COUNT = 260;
  var sparks = [];
  var sparkMesh = null;
  var SPARK_GEO = new THREE.BoxGeometry(1, 1, 1);

  function ensureSparkMesh() {
    if (sparkMesh) return;
    sparkMesh = new THREE.InstancedMesh(
      SPARK_GEO,
      new THREE.MeshBasicMaterial({ color: '#ffd9a0', transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false }),
      SPARK_COUNT
    );
    sparkMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    sparkMesh.frustumCulled = false;
    sparkMesh.count = SPARK_COUNT;
    scene.add(sparkMesh);
    var zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (var i = 0; i < SPARK_COUNT; i++) {
      sparks.push({ life: 0, pos: new THREE.Vector3(), vel: new THREE.Vector3(), size: 0, tint: 0 });
      sparkMesh.setMatrixAt(i, zero);
    }
    sparkMesh.instanceMatrix.needsUpdate = true;
  }
  ensureSparkMesh();

  var _sparkMat = new THREE.Matrix4();
  var _sparkQ = new THREE.Quaternion();
  var _sparkS = new THREE.Vector3();

  function emitSparks(at, tint, amount) {
    var made = 0;
    for (var i = 0; i < SPARK_COUNT && made < amount; i++) {
      var sp = sparks[i];
      if (sp.life > 0) continue;
      sp.life = 0.45 + rand() * 0.55;
      sp.maxLife = sp.life;
      sp.pos.copy(at);
      // 半球状炸开，偏向上
      var theta = rand() * Math.PI * 2;
      var phi = rand() * Math.PI * 0.62;
      var sp2 = 7 + rand() * 13;
      sp.vel.set(
        Math.sin(phi) * Math.cos(theta) * sp2,
        Math.cos(phi) * sp2 * 0.85 + 2,
        Math.sin(phi) * Math.sin(theta) * sp2
      );
      sp.size = 0.05 + rand() * 0.11;
      sp.tint = tint;
      made++;
    }
  }

  function updateSparks(dt) {
    var live = 0;
    for (var i = 0; i < SPARK_COUNT; i++) {
      var sp = sparks[i];
      if (sp.life <= 0) {
        _sparkS.set(0, 0, 0);
        _sparkMat.compose(sp.pos, _sparkQ, _sparkS);
        sparkMesh.setMatrixAt(i, _sparkMat);
        continue;
      }
      live++;
      sp.life -= dt;
      sp.vel.y -= 24 * dt;            // 重力
      sp.vel.multiplyScalar(1 - dt * 1.6);   // 空气阻力
      sp.pos.addScaledVector(sp.vel, dt);
      var k = Math.max(0, sp.life / sp.maxLife);
      var sc = sp.size * k;
      _sparkS.set(sc, sc, sc);
      _sparkQ.setFromAxisAngle(sp.vel.clone().normalize(), sp.life * 9);
      _sparkMat.compose(sp.pos, _sparkQ, _sparkS);
      sparkMesh.setMatrixAt(i, _sparkMat);
      if (live > 0) sparkMesh.instanceColor && sparkMesh.setColorAt(i, new THREE.Color(sp.tint));
    }
    sparkMesh.instanceMatrix.needsUpdate = true;
    if (sparkMesh.instanceColor) sparkMesh.instanceColor.needsUpdate = true;
  }

  function spawnDebris(v, fromPoint) {
    v.fade = 1;
    v.scale = 1;
    v.offset.set(0, 0, 0);
    // 沿"从撞击点向外"的方向爆开
    var dir = v.home.clone();
    if (fromPoint) dir.sub(fromPoint);
    else dir.y -= 2.5;
    if (dir.lengthSq() < 0.001) dir.set(rand() - 0.5, rand() - 0.5, rand() - 0.5);
    dir.normalize();
    // 速度加大：碎块要"飞出去"，不是"滑出去"
    var speed = 8 + rand() * 11;
    bursts.push({
      v: v,
      t: 0,
      dur: 0.85 + rand() * 0.6,
      vel: dir.multiplyScalar(speed).add(new THREE.Vector3(
        (rand() - 0.5) * 6,
        6 + rand() * 9,
        (rand() - 0.5) * 6
      )),
      axis: new THREE.Vector3(rand() - 0.5, rand() - 0.5, rand() - 0.5).normalize(),
      spin: (rand() - 0.5) * 26,
      // 碎块自己也带一点缩小，像被"打碎"
      shrink: 0.55 + rand() * 0.35
    });
  }

  function updateDock() {
    for (var i = 0; i < toolEls.length; i++) {
      var t = toolEls[i];
      var left = remainingOf(t.index);
      t.count.textContent = left;
      var dead = left === 0;
      var ready = !dead && phase === 'playing';
      t.btn.style.opacity = dead ? '0.22' : '1';
      t.btn.style.filter = dead ? 'grayscale(1) brightness(.7)' : 'none';
      t.btn.style.transform = ready ? 'translateY(0) scale(1)' : 'translateY(3px) scale(0.95)';
      // 可用时向上"浮起"并带同色辉光
      t.btn.style.boxShadow = ready
        ? '0 10px 24px rgba(0,0,0,.55),inset 0 3px 0 rgba(255,255,255,.32),'
          + 'inset -3px -3px 0 rgba(0,0,0,.22),0 0 26px ' + t.spec.color + 'cc'
        : '0 4px 12px rgba(0,0,0,.45),inset 0 2px 0 rgba(255,255,255,.12)';
    }
    progressFill.style.width = ((total - remaining) / total * 100).toFixed(1) + '%';
  }

  function applyDockVisibility() {
    var on = phase === 'playing';
    dock.style.opacity = on ? '1' : '0';
    dock.style.pointerEvents = on ? 'auto' : 'none';
    hintEl.style.opacity = on ? '0.42' : '0';
  }
  dock.style.transition = 'opacity .3s ease';
  hintEl.style.transition = 'opacity .3s ease';

  /* 11. 音频 */
  var audio = null, muted = false;
  function blip(freq, duration, type, volume, slideTo) {
    if (muted) return;
    try {
      if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
      var now = audio.currentTime, osc = audio.createOscillator(), gain = audio.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, now);
      if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
      gain.gain.setValueAtTime(volume || 0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain).connect(audio.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch (e) { /* optional */ }
  }

  /* 12. 输入 —— 拖动旋转，不误触仪器 */
  canvas.addEventListener('pointerdown', function (event) {
    canvas.focus();
    if (phase === 'title' || phase === 'done') { restart(); return; }
    if (phase !== 'playing') return;
    dragging = true;
    dragStartX = dragLastX = event.clientX;
    dragMoved = 0;
    spinAtDrag = spin;
    try { canvas.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
  });
  canvas.addEventListener('pointermove', function (event) {
    if (!dragging) return;
    var dx = event.clientX - dragLastX;
    dragLastX = event.clientX;
    dragMoved += Math.abs(dx);
    spin += dx * 0.0085;
  });
  function endPointer(event) {
    if (!dragging) return;
    dragging = false;
    if (Math.abs(event.clientX - dragStartX) > 3) spinVel = (event.clientX - dragStartX) * 0.0009;
    else spinVel = 0;
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  window.addEventListener('keydown', function (event) {
    if (event.code === 'KeyM') { muted = !muted; return; }
    if (phase === 'done' && (event.code === 'Space' || event.code === 'Enter')) { restart(); return; }
    if (phase === 'playing') {
      if (event.code === 'Digit1' || event.code === 'Numpad1') useTool(0);
      if (event.code === 'Digit2' || event.code === 'Numpad2') useTool(1);
      if (event.code === 'Digit3' || event.code === 'Numpad3') useTool(2);
      if (event.code === 'ArrowLeft' || event.code === 'KeyA') spinVel -= 2.4;
      if (event.code === 'ArrowRight' || event.code === 'KeyD') spinVel += 2.4;
    }
  });

  /* 13. 相机 —— 竖屏拉远 */
  // 模型包围盒（格空间 → 世界）
  var MODEL_H = (maxY - minY + 1) * S;          // 总高
  var MODEL_W = Math.max(maxX - minX + 1, maxZ - minZ + 1) * S; // 最大横向尺寸
  var CAM_TARGET_Y = MODEL_H * 0.5;
  /* 相机跟随「剩余体素」的包围盒，而不是固定的初始包围盒。
     否则拆到后半程模型塌矮，画面会空掉一大块。 */
  var fitH = MODEL_H, fitY = CAM_TARGET_Y, fitW = MODEL_W;
  function updateFit(dt) {
    var loY = 1e9, hiY = -1e9, loX = 1e9, hiX = -1e9, loZ = 1e9, hiZ = -1e9;
    var aliveCount = 0;
    for (var i = 0; i < voxelList.length; i++) {
      var v = voxelList[i];
      if (!v.alive) continue;
      aliveCount++;
      if (v.y < loY) loY = v.y;
      if (v.y > hiY) hiY = v.y;
      var wx = (v.x - cx) * S, wz = (v.z - cz) * S;
      if (wx < loX) loX = wx; if (wx > hiX) hiX = wx;
      if (wz < loZ) loZ = wz; if (wz > hiZ) hiZ = wz;
    }
    // 尺寸只允许缩小到原始的三分之一就停住，避免拆到后期相机一路怼近
    var targetH = aliveCount ? Math.max((hiY - loY + 1) * S, MODEL_H * 0.34) : MODEL_H * 0.34;
    var targetY = aliveCount ? ((loY + hiY + 1) * S) * 0.5 : CAM_TARGET_Y;
    var targetW = aliveCount ? Math.max(hiX - loX + S, hiZ - loZ + S, S * 3) : MODEL_W;
    // 平滑跟随，避免每拆一下就跳一下
    var k = Math.min(1, dt * 3.2);
    fitH = lerp(fitH, targetH, k);
    fitY = lerp(fitY, targetY, k);
    fitW = lerp(fitW, targetW, k);
  }

  function cameraDistance() {
    var vFov = camera.fov * Math.PI / 180;
    var aspect = camera.aspect || 1;
    var hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    // 拆到后期只剩几粒时，不要一路放大到贴脸：给一个下限，保留展厅的空间感
    var h = Math.max(fitH, MODEL_H * 0.62);
    var w = Math.max(fitW, MODEL_W * 0.62);
    // 高度用 0.66、宽度用 0.78：横屏时宽度不是瓶颈，别让相机被拉太近
    var forHeight = (h * 0.5) / (Math.tan(vFov / 2) * 0.66);
    var forWidth = (w * 0.5) / (Math.tan(hFov / 2) * 0.78);
    return Math.max(forHeight, forWidth) * 1.04 + 2.6;
  }

  // 模型中心在屏幕上的目标位置（NDC，正数=偏上）。竖屏底部被仪器条占掉，所以让模型略微上浮。
  function placeCamera(dt) {
    var d = cameraDistance();
    var tanV = Math.tan(camera.fov * Math.PI / 360);
    var aspect = camera.aspect || 1;
    // 底部永远有仪器条，所以任何宽高比下都要让模型上浮一点
    var liftNdc = aspect < 0.70 ? 0.145 : (aspect < 0.85 ? 0.10 : (aspect < 1.35 ? 0.075 : 0.055));
    // 视线目标下移 liftWorld，模型就在屏幕上浮 liftNdc
    var liftWorld = liftNdc * d * tanV;
    // 震屏：高频抖动，快速衰减
    var sx = 0, sy = 0, sr = 0;
    if (screenShake > 0.001) {
      var amp = screenShake * 0.62;
      var tNow = performance.now() * 0.001;
      sx = Math.sin(tNow * 61) * amp;
      sy = Math.cos(tNow * 47) * amp * 0.75;
      sr = Math.sin(tNow * 53) * screenShake * 0.018;
      screenShake = Math.max(0, screenShake - dt * 4.2);
    }
    camera.position.set(sx, fitY + d * 0.20 + sy, d);
    camera.lookAt(0, fitY - liftWorld, 0);
    camera.rotation.z += sr;
  }

  /* 尺寸变化要持续监听，不能只在启动时量一次。
     侧栏预览 / iframe 里，初始化时容器经常还是 0 尺寸，
     那样 camera.aspect 会是 0 或 NaN，整只熊会被算到屏幕外。 */
  var lastW = 0, lastH = 0;
  function resize() {
    var w = Math.max(1, Math.round(canvas.clientWidth || window.innerWidth || 1));
    var h = Math.max(1, Math.round(canvas.clientHeight || window.innerHeight || 1));
    if (w === lastW && h === lastH) return;
    lastW = w; lastH = h;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', resize);
  // ResizeObserver 能抓到 iframe / 侧栏那种 window 尺寸不变、容器却变了的情况
  if (window.ResizeObserver) {
    try { new ResizeObserver(resize).observe(canvas); } catch (e) { /* 老浏览器 */ }
  }
  document.addEventListener('visibilitychange', resize);
  resize();
  // 启动后几帧内再校正几次，覆盖"容器尺寸延迟就绪"的情况
  [60, 220, 600, 1400].forEach(function (ms) { setTimeout(resize, ms); });

  /* 13.5 自检 —— 有些环境（老 GPU、软件渲染、受限 iframe）
     InstancedMesh + 阴影组合会画不出来，画面全黑。
     启动后读一次像素，发现全黑就降级：关阴影、降像素比，再试一次。 */
  var selfChecked = false, degraded = false;
  function selfCheck() {
    if (selfChecked) return;
    selfChecked = true;
    try {
      var gl = renderer.getContext();
      var w = Math.min(64, renderer.domElement.width);
      var h = Math.min(64, renderer.domElement.height);
      if (!w || !h) return;
      var buf = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      var lit = 0;
      for (var i = 0; i < buf.length; i += 4) {
        if (buf[i] + buf[i + 1] + buf[i + 2] > 24) lit++;
      }
      if (lit < 8) {
        // 全黑：降级重来
        degraded = true;
        renderer.shadowMap.enabled = false;
        renderer.setPixelRatio(1);
        rebuildInstances();
        post({ type: 'error', message: 'render degraded: scene was empty, shadows off' });
      }
    } catch (e) { /* 读不到就算了 */ }
  }

  /* 14. 主循环 */
  var last = performance.now();
  var tmpQ = new THREE.Quaternion();
  function frame(now) {
    var dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;
    if (dt > 0) fps = lerp(fps, 1 / dt, 0.05);

    try {
      if (phase === 'playing') elapsed += dt;

      // 自转 + 惯性
      if (!dragging) {
        spin += spinVel;
        spinVel *= 1 - Math.min(1, dt * 3.4);
        if (Math.abs(spinVel) < 0.004) {
          // 基础自转：恒定角速度，肉眼可见地转
          spin += R.autoSpin * dt;
          spinVel = 0;
        }
      }
      voxelGroup.rotation.y = spin;
      // 脸片始终朝向镜头；但只在模型接近正面时显示，
      // 否则转到侧面时五官会"飘"在侧脸上。
      // 脸片挂在模型前方，跟着模型一起转（它属于这只熊，不该脱离）
      // 脸片贴在头部球面上随角度移动：半径略小于头半径，避免飘到轮廓外
      var faceR = FACE_Z * 0.62;
      faceDecal.quaternion.copy(voxelGroup.quaternion);
      faceDecal.position.set(
        Math.sin(spin) * faceR,
        FACE_Y + voxelGroup.position.y,
        Math.cos(spin) * faceR
      );
      // 转到背面时淡出（此时本该看不见脸）
      var back = Math.cos(spin);
      // 熊快被拆光 / 正在崩塌时，脸也要一起消失（否则会剩一张脸飘在空中）
      var bodyLeft = total > 0 ? remaining / total : 0;
      var fadeByBody = clamp((bodyLeft - COLLAPSE_AT * 0.55) / (COLLAPSE_AT * 0.35), 0, 1);
      faceDecal.material.opacity = clamp((back + 0.35) / 0.5, 0, 1) * fadeByBody;
      faceDecal.visible = faceDecal.material.opacity > 0.02;

      // 碎片动画：只改 offset / rot / scale，最后统一刷一次实例矩阵
      var debrisDirty = false;
      for (var b = bursts.length - 1; b >= 0; b--) {
        var burst = bursts[b];
        burst.t += dt;
        var k = burst.t / burst.dur;
        var vo = burst.v;
        if (k >= 1) {
          vo.scale = 0;
          vo.fade = 0;
          bursts.splice(b, 1);
          debrisDirty = true;
          continue;
        }
        vo.offset.set(
          burst.vel.x * burst.t,
          burst.vel.y * burst.t - 9.2 * burst.t * burst.t,
          burst.vel.z * burst.t
        );
        _q.setFromAxisAngle(burst.axis, burst.spin * burst.t);
        vo.quat = vo.quat || new THREE.Quaternion();
        vo.quat.copy(_q);
        vo.scale = Math.max(0.001, (1 - k * 0.88) * (burst.shrink || 1));
        debrisDirty = true;
      }
      if (debrisDirty) rebuildInstances();
      updateSparks(dt);
      updateCollapse(dt);
      updateReticle(dt);
      updateRings(dt);
      blastClock += dt;
      updateProjectiles(dt);
      updatePendingBlasts();

      // 出货前的轻微呼吸
      var bob = Math.sin(now * 0.0011) * 0.075;
      voxelGroup.position.y = bob;
      updateFit(dt);
      placeCamera(dt);

      haloDisc.material.opacity = 0.42 + Math.sin(now * 0.0016) * 0.08 + flashAmount * 0.5;
      fill.intensity = 13 + Math.sin(now * 0.0021) * 2 + flashAmount * 26;
      // 冲击闪光：命中瞬间整个展厅提亮一下
      if (flashAmount > 0.001) {
        renderer.toneMappingExposure = 1.35 + flashAmount * 0.55;
        flashAmount *= Math.pow(0.001, dt);
        if (flashAmount < 0.01) flashAmount = 0;
      } else {
        renderer.toneMappingExposure = 1.35;
      }

      // HUD 刷新
      if (phase === 'playing') updateDock();
      renderer.render(scene, camera);
    } catch (error) {
      reportError(error && error.message || error);
      throw error;
    }
    requestAnimationFrame(frame);
  }

  /* 15. 开场 */
  updateDock();
  setPhase('title');
  cardTitle.textContent = TITLE.replace(/·.*$/, '· ' + ACTIVE_MODEL.name);
  cardBody.innerHTML = '这是一只由 ' + total + ' 粒体素拼成的' + ACTIVE_MODEL.name + '。<br>按颜色开炮，一口气打掉整片同色补丁。';
  cardButton.textContent = '开始拆解';
  card.style.opacity = '1';
  card.style.pointerEvents = 'auto';
  card.style.transform = 'translateX(-50%) scale(1)';
  var startHandler = function (event) {
    event.preventDefault();
    event.stopPropagation();
    cardButton.textContent = '再来一只';
    restart();
  };
  cardButton.addEventListener('pointerdown', startHandler, { once: true });

  requestAnimationFrame(frame);
  setTimeout(selfCheck, 1200);

  /* 16. 体素近景（Game Studio 侧栏 / playtest 用） */
  var renderer3 = null;
  function renderSlots(size) {
    size = size || 256;
    if (!renderer3) {
      var c = document.createElement('canvas');
      renderer3 = new THREE.WebGLRenderer({ canvas: c, antialias: true, alpha: true, preserveDrawingBuffer: true });
      renderer3.setClearColor(0x000000, 0);
    }
    renderer3.setPixelRatio(1);
    renderer3.setSize(size, size, false);
    var out = {};
    var stage = new THREE.Scene();
    stage.add(new THREE.HemisphereLight('#ffe6c2', '#2a1d16', 1.5));
    var k2 = new THREE.DirectionalLight('#ffd9a8', 2.4);
    k2.position.set(-3, 5, 4);
    stage.add(k2);
    var g = new THREE.Group();
    rebuildInstances();
    for (var ci = 0; ci < INSTANCES.length; ci++) {
      var src = INSTANCES[ci];
      if (!src.count) continue;
      var copy = new THREE.InstancedMesh(src.geometry, src.material, src.count);
      copy.count = src.count;
      for (var ii = 0; ii < src.count; ii++) {
        src.getMatrixAt(ii, _m4);
        copy.setMatrixAt(ii, _m4);
      }
      copy.instanceMatrix.needsUpdate = true;
      g.add(copy);
    }
    g.rotation.y = 0.45;
    stage.add(g);
    var boxSize = new THREE.Box3().setFromObject(g).getSize(new THREE.Vector3());
    var cam = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
    var dist = Math.max(boxSize.x, boxSize.y, boxSize.z) / (2 * Math.tan(15 * Math.PI / 180)) * 1.2;
    cam.position.set(0.4, 0.35, 1).normalize().multiplyScalar(dist);
    cam.lookAt(0, 0, 0);
    var center = new THREE.Box3().setFromObject(g).getCenter(new THREE.Vector3());
    g.position.sub(center);
    renderer3.render(stage, cam);
    out.teddy = renderer3.domElement.toDataURL('image/png');
    return out;
  }
  window.__renderSlots = renderSlots;
  setTimeout(function () {
    if (!parentWindow) return;
    try { post({ type: 'renders', renders: renderSlots(256) }); } catch (error) { reportError('renders failed: ' + (error && error.message || error)); }
  }, 600);

  /* 17. STATE */
  function heroOnScreen() { return true; }
  window.__gameState = function () {
    return {
      phase: phase,
      score: score,
      hearts: 1,
      fps: Math.round(fps),
      hero: { x: 0, y: 0 },
      pickups: [],
      enemies: [],
      world: { w: 1, h: 1 },
      heroOnScreen: true,
      // 供自动试玩
      remaining: remaining,
      total: total,
      tools: MATERIALS.map(function (m, i) { return { material: i, color: m.key, left: remainingOf(i) }; })
    };
  };

  /* 18. 自动试玩：每次挑「当前暴露最多」的仪器，没有充能就等 */
  window.__autoplay = function (state) {
    if (phase !== 'playing') return;
    // 自动试玩：优先消掉当前剩余最多的颜色（大块先清，最能推进）
    var best = -1, bestN = 0;
    for (var i = 0; i < MATERIALS.length; i++) {
      var n = remainingOf(i);
      if (n > bestN) { bestN = n; best = i; }
    }
    if (best >= 0) useTool(best);
  };
})();
