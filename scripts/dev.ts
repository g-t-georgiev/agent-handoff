// Runs the API server and the Vite+ dev server together. Ctrl+C stops both.

const children = [
  Bun.spawn(['bun', 'run', 'dev:server'], { stdout: 'inherit', stderr: 'inherit' }),
  Bun.spawn(['bun', 'run', 'dev:ui'], { stdout: 'inherit', stderr: 'inherit' }),
];

const stop = () => {
  for (const child of children) child.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// If either one exits, stop the other so nothing is left running.
await Promise.race(children.map((c) => c.exited));
stop();
