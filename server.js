const express = require('express');
const multer = require('multer');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const os = require('os');
const tvControl = require('./tv-control');

const PORT = process.env.PORT || 3000;
const SCREEN_IDS = ['1', '2', '3'];
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const CONFIG_PATH = path.join(__dirname, 'config', 'screens.json');

// El control fisico del TV (Wake-on-LAN, abrir navegador, apagar) solo tiene sentido
// on-premise, donde el servidor y los televisores estan en la MISMA LAN. En la demo
// publica de Render no hay ningun TV real que controlar y esas rutas abren conexiones
// salientes a la IP que escriba el visitante (SSRF). Por eso el control queda detras de
// este flag, apagado por defecto: la demo publica sigue 100% usable, solo se desactiva
// lo que ahi no funciona igualmente. Para un despliegue on-prem: ALLOW_TV_CONTROL=1.
const TV_CONTROL_HABILITADO = /^(1|on|true|yes)$/i.test(process.env.ALLOW_TV_CONTROL || '');

// Cuota de disco por pantalla. Render Free tiene disco efimero y pequeño; sin tope un
// anonimo llena el disco subiendo imagenes en bucle y deja la demo inservible. Se rota
// FIFO (se borran las mas antiguas) para no cerrar nunca la puerta a subir.
const MAX_IMAGENES_POR_PANTALLA = Number(process.env.MAX_IMAGENES_POR_PANTALLA || 40);
const MAX_BYTES_POR_PANTALLA = Number(process.env.MAX_BYTES_POR_PANTALLA || 60 * 1024 * 1024);

// Origenes autorizados a enmarcar el panel (el portafolio embebe /admin en un iframe).
// Se permite ese origen + los previews de Vercel; cualquier otro sitio no puede
// enmarcarlo (defensa contra clickjacking) sin romper la demo embebida.
const FRAME_ANCESTORS =
  process.env.TV_FRAME_ANCESTORS ||
  "'self' https://www.pixiesdesigngroup.com https://pixiesdesigngroup.com https://portafolio-pixies.vercel.app https://*.vercel.app";

const app = express();
app.disable('x-powered-by'); // no anunciar Express/version
const server = http.createServer(app);
const io = new Server(server);

// ---------- Config persistente (nombre, intervalo y orden de imagenes por pantalla) ----------
function defaultConfig() {
  const cfg = {};
  SCREEN_IDS.forEach((id, i) => {
    cfg[id] = {
      name: `Pantalla ${i + 1}`,
      interval: 8,
      order: [],
      tv: { ip: '', mac: '', token: null },
    };
  });
  return cfg;
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    const fallback = defaultConfig();
    // asegurar que existan todas las pantallas y todos los campos esperados
    SCREEN_IDS.forEach((id) => {
      if (!parsed[id]) {
        parsed[id] = fallback[id];
      } else if (!parsed[id].tv) {
        parsed[id].tv = fallback[id].tv;
      }
    });
    return parsed;
  } catch (e) {
    return defaultConfig();
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

let config = loadConfig();

// ---------- Utilidades ----------
function screenDir(id) {
  return path.join(UPLOADS_DIR, `screen${id}`);
}

// Las carpetas de imagenes no se versionan (.gitignore excluye uploads/**), asi que
// en una instalacion limpia —o dentro del contenedor, donde .dockerignore tampoco las
// copia— no existen. Hay que crearlas al arrancar y antes de cada lectura: sin esto
// readdirSync lanza ENOENT sin capturar y el proceso entero se cae.
function ensureScreenDirs() {
  SCREEN_IDS.forEach((id) => fs.mkdirSync(screenDir(id), { recursive: true }));
}

// La demo publica corre sin disco persistente (el plan free no lo tiene), asi que en
// cada reinicio uploads/ vuelve a estar vacio y quien entra se encuentra tres pantallas
// en blanco: parece que el sistema no funciona, cuando en realidad esta recien
// arrancado. seed/ SI se versiona y trae un cartel de ejemplo por pantalla; se copia
// solo si la carpeta esta vacia, para no pisar lo que haya subido alguien.
const SEED_DIR = path.join(__dirname, 'seed');
const SEED_POR_PANTALLA = { 1: 'menu.png', 2: 'promo.png', 3: 'bienvenida.png' };

function seedScreensIfEmpty() {
  SCREEN_IDS.forEach((id) => {
    const origen = path.join(SEED_DIR, SEED_POR_PANTALLA[id] || '');
    const dir = screenDir(id);
    try {
      if (!fs.existsSync(origen)) return;
      if (fs.readdirSync(dir).filter((f) => !f.startsWith('.')).length > 0) return;
      fs.copyFileSync(origen, path.join(dir, SEED_POR_PANTALLA[id]));
    } catch (e) {
      console.error(`[arranque] no se pudo sembrar la pantalla ${id}:`, e.message);
    }
  });
}

try {
  ensureScreenDirs();
  seedScreensIfEmpty();
} catch (e) {
  // Si el proceso no tiene permiso de escritura, se avisa y se sigue sirviendo:
  // las pantallas se veran vacias, pero el servidor no se cae.
  console.error('[arranque] no se pudieron crear las carpetas de imagenes:', e.message);
}

function isValidScreen(id) {
  return SCREEN_IDS.includes(id);
}

function syncOrderWithDisk(id) {
  const dir = screenDir(id);
  let filesOnDisk;
  try {
    fs.mkdirSync(dir, { recursive: true });
    filesOnDisk = fs.readdirSync(dir).filter((f) => !f.startsWith('.'));
  } catch (e) {
    // Esta funcion la llaman las rutas HTTP y los eventos de socket. Una excepcion
    // aqui, fuera del manejador de Express, se lleva por delante todo el proceso.
    console.error(`[pantalla ${id}] no se pudo leer ${dir}:`, e.message);
    return config[id].order;
  }
  let order = config[id].order.filter((f) => filesOnDisk.includes(f));
  filesOnDisk.forEach((f) => {
    if (!order.includes(f)) order.push(f);
  });
  config[id].order = order;
  return order;
}

function getServerLanIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return null;
}

function getScreenState(id) {
  const order = syncOrderWithDisk(id);
  const tv = config[id].tv || { ip: '', mac: '', token: null };
  return {
    id,
    name: config[id].name,
    interval: config[id].interval,
    images: order.map((filename) => ({
      filename,
      url: `/images/screen${id}/${filename}`,
    })),
    tv: {
      ip: tv.ip || '',
      mac: tv.mac || '',
      paired: !!tv.token,
    },
  };
}

function broadcastScreenUpdate(id) {
  const state = getScreenState(id);
  io.to(`screen-${id}`).emit('screen:update', state);
  io.to('admin').emit('screen:update', state);
}

// ---------- Seguridad: cabeceras, rate limit, validacion ----------

// Cabeceras de seguridad en todas las respuestas. No hay sesion que robar (el panel es
// publico a proposito), asi que esto es defensa en profundidad barata: no adivinar tipos,
// no filtrar el referer, y solo dejar que el portafolio enmarque el panel.
function cabecerasSeguridad(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', `frame-ancestors ${FRAME_ANCESTORS}`);
  next();
}

// Rate limit en memoria por IP para las rutas de escritura. Sin dependencias nuevas:
// una ventana deslizante simple basta para cortar el abuso anonimo (subidas en bucle,
// disparos de control). No afecta a un usuario normal del panel.
const RL_VENTANA_MS = 60_000;
const RL_MAX = Number(process.env.RATE_LIMIT_MAX || 60);
const rlHits = new Map();
function rateLimitEscritura(req, res, next) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'local';
  const ahora = Date.now();
  // higiene: purga periodica para que el Map no crezca sin fin
  if (rlHits.size > 5000) {
    for (const [k, v] of rlHits) if (v.every((t) => ahora - t >= RL_VENTANA_MS)) rlHits.delete(k);
  }
  const lista = (rlHits.get(ip) || []).filter((t) => ahora - t < RL_VENTANA_MS);
  lista.push(ahora);
  rlHits.set(ip, lista);
  if (lista.length > RL_MAX) {
    return res.status(429).json({ error: 'Demasiadas peticiones, espera un momento e intenta de nuevo' });
  }
  next();
}

// Validacion de formato de IP y MAC del TV. Corta la inyeccion de host/puerto/ruta
// (p.ej. "127.0.0.1:9099/path#") que convertia el control del TV en un SSRF con destino
// arbitrario. Solo IPv4 con puerto opcional, o vacio para "sin configurar".
function ipTvValida(ip) {
  if (ip === '') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?$/.exec(ip);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) if (Number(m[i]) > 255) return false;
  if (m[5] !== undefined && Number(m[5]) > 65535) return false;
  return true;
}
function macTvValida(mac) {
  return mac === '' || /^[0-9A-Fa-f]{2}([:-][0-9A-Fa-f]{2}){5}$/.test(mac);
}

// El control del TV solo esta disponible con ALLOW_TV_CONTROL=1 (on-prem). En la demo
// publica responde 501 y NO abre ninguna conexion saliente.
function requiereControlTv(_req, res, next) {
  if (!TV_CONTROL_HABILITADO) {
    return res.status(501).json({
      ok: false,
      error: 'El control fisico del TV no esta disponible en la demo publica (requiere estar en la misma red local que el televisor).',
    });
  }
  next();
}

// Aplica una cuota FIFO a la carpeta de una pantalla: si supera el numero de imagenes o
// los bytes permitidos, borra las mas antiguas (y las quita del orden) hasta caber. Asi
// la demo se auto-limpia y nunca llena el disco de Render.
function aplicarCuotaPantalla(id) {
  const dir = screenDir(id);
  let archivos;
  try {
    archivos = fs
      .readdirSync(dir)
      .map((n) => {
        try {
          const st = fs.statSync(path.join(dir, n));
          return { n, mtime: st.mtimeMs, size: st.size };
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtime - b.mtime); // mas antiguas primero
  } catch (e) {
    return;
  }
  let total = archivos.reduce((s, f) => s + f.size, 0);
  while (archivos.length > 0 && (archivos.length > MAX_IMAGENES_POR_PANTALLA || total > MAX_BYTES_POR_PANTALLA)) {
    const viejo = archivos.shift();
    try {
      fs.unlinkSync(path.join(dir, viejo.n));
    } catch (e) {
      /* si no se puede borrar, al menos se descuenta para no bloquear el bucle */
    }
    total -= viejo.size;
    if (config[id] && Array.isArray(config[id].order)) {
      config[id].order = config[id].order.filter((f) => f !== viejo.n);
    }
  }
}

// ---------- Middlewares ----------
app.use(cabecerasSeguridad);
app.use(express.json());
// Health check para el proveedor de hosting (Render): responde 200 sin tocar estado.
app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));
// nosniff: aunque ya se fuerza la extension al guardar, si algo se colara igual el
// navegador no debe adivinar el tipo y acabar ejecutando HTML servido desde este origen.
app.use(
  '/images',
  express.static(UPLOADS_DIR, {
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    },
  })
);
app.use('/admin', express.static(path.join(__dirname, 'public', 'admin')));
app.use(express.static(path.join(__dirname, 'public')));

// Tipos aceptados y la extension con la que se guardan. La extension SIEMPRE sale de
// aqui, nunca del nombre que manda el cliente: heredar file.originalname permitia subir
// un "evil.html" declarandolo image/png y quedaba servido bajo /images como text/html,
// o sea XSS almacenado en el mismo origen de la demo.
const TIPOS_PERMITIDOS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

// Firmas de los formatos aceptados. file.mimetype es solo la cabecera que envia el
// cliente, asi que despues de guardar hay que mirar los bytes de verdad.
function esImagenDeVerdad(buf) {
  if (buf.length < 12) return false;
  const hex = buf.subarray(0, 4).toString('hex');
  if (hex === '89504e47') return true; // PNG
  if (hex.startsWith('ffd8ff')) return true; // JPEG
  if (buf.subarray(0, 3).toString('ascii') === 'GIF') return true; // GIF
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true; // WEBP
  }
  return false;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const id = req.params.id;
    cb(null, screenDir(id));
  },
  filename: (req, file, cb) => {
    const ext = TIPOS_PERMITIDOS[file.mimetype] || '.bin';
    const safeBase = path
      .basename(file.originalname, path.extname(file.originalname))
      .replace(/[^a-zA-Z0-9-_]/g, '_')
      .slice(0, 60);
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
    cb(null, `${safeBase}-${unique}${ext}`);
  },
});

const MAX_MB_IMAGEN = Number(process.env.MAX_MB_IMAGEN || 8);
const upload = multer({
  storage,
  // una cartelera no necesita imagenes de 25MB; bajarlo reduce el coste de cada subida
  limits: { fileSize: MAX_MB_IMAGEN * 1024 * 1024, files: 12 },
  fileFilter: (req, file, cb) => {
    if (TIPOS_PERMITIDOS[file.mimetype]) {
      cb(null, true);
    } else {
      cb(new Error('Solo se permiten imagenes (jpg, png, gif, webp)'));
    }
  },
});

function checkScreenParam(req, res, next) {
  if (!isValidScreen(req.params.id)) {
    return res.status(404).json({ error: 'Pantalla no encontrada' });
  }
  next();
}

// Pagina que se abre en el navegador del TV
app.get('/display/:id', (req, res) => {
  if (!isValidScreen(req.params.id)) {
    return res.status(404).send('Pantalla no encontrada. Usa /display/1, /display/2 o /display/3');
  }
  res.sendFile(path.join(__dirname, 'public', 'display.html'));
});

// ---------- Control del TV (encender por red, abrir navegador) ----------

// Guardar IP y MAC del TV de esta pantalla
app.post('/api/screens/:id/tv/settings', checkScreenParam, requiereControlTv, (req, res) => {
  const { id } = req.params;
  const { ip, mac } = req.body;
  const ipLimpia = typeof ip === 'string' ? ip.trim() : '';
  const macLimpia = typeof mac === 'string' ? mac.trim() : '';
  // Validar formato ANTES de guardar: corta la inyeccion de host/puerto/ruta (SSRF) y
  // evita que un string gigante engorde screens.json.
  if (!ipTvValida(ipLimpia)) {
    return res.status(400).json({ ok: false, error: 'IP invalida: usa formato IPv4 (ej. 192.168.1.50) con puerto opcional' });
  }
  if (!macTvValida(macLimpia)) {
    return res.status(400).json({ ok: false, error: 'MAC invalida: usa formato AA:BB:CC:DD:EE:FF' });
  }
  config[id].tv = config[id].tv || { ip: '', mac: '', token: null };
  if (typeof ip === 'string') config[id].tv.ip = ipLimpia;
  if (typeof mac === 'string') config[id].tv.mac = macLimpia;
  saveConfig(config);
  res.json(getScreenState(id));
});

// Encender el TV por Wake-on-LAN
app.post('/api/screens/:id/tv/wake', checkScreenParam, requiereControlTv, async (req, res) => {
  const { id } = req.params;
  try {
    await tvControl.wakeTv(config[id].tv.mac);
    res.json({ ok: true, message: 'Senal de encendido enviada' });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Abrir el navegador del TV (la URL debe quedar configurada como pagina de inicio en el TV, ver README)
app.post('/api/screens/:id/tv/open-browser', checkScreenParam, requiereControlTv, async (req, res) => {
  const { id } = req.params;
  const tv = config[id].tv || {};
  const lanIp = getServerLanIp();
  const targetUrl = lanIp ? `http://${lanIp}:${PORT}/display/${id}` : null;
  try {
    const result = await tvControl.openBrowserToUrl(tv.ip, tv.token);
    if (result.token) {
      config[id].tv.token = result.token;
      saveConfig(config);
    }
    res.json({
      ok: true,
      url: targetUrl,
      via: result.method,
      message: 'Navegador abierto. Si la pagina de inicio del TV no esta configurada con esta URL, configurala una vez en el navegador del TV.',
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message, url: targetUrl });
  }
});

// Apagar el TV (envia la tecla de encendido/apagado)
app.post('/api/screens/:id/tv/power-off', checkScreenParam, requiereControlTv, async (req, res) => {
  const { id } = req.params;
  const tv = config[id].tv || {};
  try {
    const newToken = await tvControl.sendKey(tv.ip, tv.token, 'KEY_POWER');
    config[id].tv.token = newToken;
    saveConfig(config);
    res.json({ ok: true, message: 'Senal de apagado enviada' });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Olvidar el emparejamiento (borra el token guardado para forzar uno nuevo)
app.post('/api/screens/:id/tv/forget', checkScreenParam, (req, res) => {
  const { id } = req.params;
  config[id].tv = config[id].tv || { ip: '', mac: '', token: null };
  config[id].tv.token = null;
  saveConfig(config);
  res.json(getScreenState(id));
});

// Diagnostico: listar apps instaladas en el TV (para encontrar el appId real del navegador)
app.post('/api/screens/:id/tv/list-apps', checkScreenParam, requiereControlTv, async (req, res) => {
  const { id } = req.params;
  const tv = config[id].tv || {};
  try {
    const apps = await tvControl.getInstalledApps(tv.ip, tv.token);
    res.json({ ok: true, apps });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ---------- API ----------

// Listado de todas las pantallas
app.get('/api/screens', (req, res) => {
  const all = {};
  SCREEN_IDS.forEach((id) => {
    all[id] = getScreenState(id);
  });
  res.json(all);
});

// Estado de una pantalla
app.get('/api/screens/:id', checkScreenParam, (req, res) => {
  res.json(getScreenState(req.params.id));
});

// Subir una o varias imagenes
app.post(
  '/api/screens/:id/images',
  rateLimitEscritura,
  checkScreenParam,
  upload.array('images', 12),
  (req, res) => {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No se recibieron archivos' });
    }
    const id = req.params.id;

    // Segunda barrera: el tipo declarado en el multipart lo pone el cliente, asi que ya
    // en disco se comprueban los bytes reales. Lo que no sea una imagen se borra y no
    // llega a entrar en el orden de la pantalla.
    const validos = [];
    for (const f of req.files) {
      let ok = false;
      try {
        const fd = fs.openSync(f.path, 'r');
        const cabecera = Buffer.alloc(12);
        fs.readSync(fd, cabecera, 0, 12, 0);
        fs.closeSync(fd);
        ok = esImagenDeVerdad(cabecera);
      } catch (e) {
        ok = false;
      }
      if (ok) {
        validos.push(f);
      } else {
        try {
          fs.unlinkSync(f.path);
        } catch (e) {
          /* si no se puede borrar, al menos no se referencia */
        }
      }
    }
    if (validos.length === 0) {
      return res.status(400).json({ error: 'El archivo no es una imagen valida' });
    }
    validos.forEach((f) => config[id].order.push(f.filename));
    // Cuota FIFO: si esta pantalla supera el tope de imagenes/bytes, borra las mas
    // antiguas hasta caber. Impide que un anonimo llene el disco de Render.
    aplicarCuotaPantalla(id);
    saveConfig(config);
    broadcastScreenUpdate(id);
    res.json(getScreenState(id));
  }
);

// Borrar una imagen
app.delete('/api/screens/:id/images/:filename', rateLimitEscritura, checkScreenParam, (req, res) => {
  const { id, filename } = req.params;
  const safeFilename = path.basename(filename);
  const filePath = path.join(screenDir(id), safeFilename);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  config[id].order = config[id].order.filter((f) => f !== safeFilename);
  saveConfig(config);
  broadcastScreenUpdate(id);
  res.json(getScreenState(id));
});

// Reordenar imagenes
app.post('/api/screens/:id/reorder', checkScreenParam, (req, res) => {
  const { id } = req.params;
  const { order } = req.body;
  if (!Array.isArray(order)) {
    return res.status(400).json({ error: 'order debe ser un arreglo' });
  }
  const current = syncOrderWithDisk(id);
  const validOrder = order.filter((f) => current.includes(f));
  current.forEach((f) => {
    if (!validOrder.includes(f)) validOrder.push(f);
  });
  config[id].order = validOrder;
  saveConfig(config);
  broadcastScreenUpdate(id);
  res.json(getScreenState(id));
});

// Configuracion (nombre, intervalo en segundos)
app.post('/api/screens/:id/settings', checkScreenParam, (req, res) => {
  const { id } = req.params;
  const { name, interval } = req.body;
  if (typeof name === 'string' && name.trim()) {
    config[id].name = name.trim().slice(0, 40);
  }
  if (typeof interval === 'number' && interval >= 2 && interval <= 300) {
    config[id].interval = interval;
  }
  saveConfig(config);
  broadcastScreenUpdate(id);
  res.json(getScreenState(id));
});

// ---------- Estado de conexion de cada pantalla (online/offline) ----------
const connectedDisplays = {}; // id -> count de sockets conectados

function broadcastStatus() {
  const status = {};
  SCREEN_IDS.forEach((id) => {
    status[id] = (connectedDisplays[id] || 0) > 0;
  });
  io.to('admin').emit('status:update', status);
}

// Manejador de errores. Sin esto, un fallo de multer (archivo demasiado grande, tipo no
// permitido) sale como la pagina de error de Express con la traza completa: le enseña al
// visitante rutas del servidor y no le dice nada util.
app.use((err, _req, res, _next) => {
  console.error('[error]', err.message);
  // Solo se devuelven al cliente mensajes de errores conocidos y seguros (limites de
  // multer, filtro de tipo). Cualquier otro error (disco lleno con ENOSPC/EACCES, bug
  // interno) llevaria rutas absolutas del servidor en el mensaje: se responde generico.
  let mensaje = 'Peticion invalida';
  if (err.code === 'LIMIT_FILE_SIZE') {
    mensaje = `La imagen supera el limite de ${MAX_MB_IMAGEN} MB`;
  } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
    mensaje = 'Demasiados archivos en una sola subida';
  } else if (typeof err.message === 'string' && err.message.startsWith('Solo se permiten imagenes')) {
    mensaje = err.message;
  }
  res.status(400).json({ error: mensaje });
});

io.on('connection', (socket) => {
  socket.on('display:join', (id) => {
    if (!isValidScreen(id)) return;
    socket.data.screenId = id;
    socket.join(`screen-${id}`);
    connectedDisplays[id] = (connectedDisplays[id] || 0) + 1;
    broadcastStatus();
    socket.emit('screen:update', getScreenState(id));
  });

  socket.on('admin:join', () => {
    socket.join('admin');
    broadcastStatus();
  });

  socket.on('disconnect', () => {
    const id = socket.data.screenId;
    if (id && connectedDisplays[id]) {
      connectedDisplays[id] -= 1;
      broadcastStatus();
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getServerLanIp();
  console.log(`Servidor de senalizacion corriendo en http://0.0.0.0:${PORT}`);
  if (lanIp) {
    console.log(`IP detectada en la red local: ${lanIp}`);
    console.log(`Panel de administracion: http://${lanIp}:${PORT}/admin`);
    SCREEN_IDS.forEach((id) => {
      console.log(`Pantalla ${id}: http://${lanIp}:${PORT}/display/${id}`);
    });
  } else {
    console.log('No se pudo detectar automaticamente la IP de red local.');
    console.log(`Panel de administracion: http://<IP-DE-TU-PC>:${PORT}/admin`);
  }
});
