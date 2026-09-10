/**
 * PM2 process definition for running brouter in production on a VPS.
 *
 * Why .cjs: this project is an ESM package ("type": "module"), but PM2 loads its
 * config with require(), which only accepts CommonJS. The .cjs extension forces
 * CommonJS regardless of the package type, so `module.exports` works here.
 *
 * Usage on the server, from the project root:
 *   npm install          # native better-sqlite3 needs build tools present
 *   npm run build        # compile TypeScript to dist/
 *   pm2 start ecosystem.config.cjs
 *   pm2 save && pm2 startup   # survive reboots (run the line `startup` prints)
 *
 * This runs the compiled dist/index.js — NOT tsx — because production should not
 * depend on a TypeScript runtime. Run `npm run build` after every code update,
 * then `pm2 reload brouter`.
 */
module.exports = {
  apps: [
    {
      name: "brouter",
      script: "dist/index.js",
      // Node loads .env itself (config.ts imports dotenv/config), so PM2 does not
      // need to inject it. Anything set here would only override the file.
      cwd: __dirname,

      // A single instance: the SQLite store is a local file with no cross-process
      // coordination, so a cluster of workers would race on the same database.
      instances: 1,
      exec_mode: "fork",

      // Restart on crash, but stop flapping: if it dies 10 times inside the first
      // 10s of uptime, hold it down rather than burning CPU on a boot loop (e.g. a
      // bad .env). Fix the cause, then `pm2 reload brouter`.
      autorestart: true,
      min_uptime: "10s",
      max_restarts: 10,

      // Recycle if the process leaks past 500 MB — a safety net, not a routine.
      max_memory_restart: "500M",

      // Give in-flight requests time to drain on reload/stop. index.ts stops
      // listening, lets active requests finish, then closes the DB on SIGTERM/SIGINT.
      kill_timeout: 10000,

      // Timestamped, merged logs. PM2 keeps these under ~/.pm2/logs by default;
      // pointing them at the project keeps a deploy's logs next to its code.
      time: true,
      merge_logs: true,
      out_file: "./logs/brouter-out.log",
      error_file: "./logs/brouter-error.log",

      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
