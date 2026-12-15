// Runs before `npm run dev` and `npm start`: applies pending database migrations and regenerates
// the Prisma client. Both are safe to repeat. A failure is reported but never blocks the server
// from starting, so a missing database still gives the usual startup error.
import { spawnSync } from 'node:child_process';

const steps = [
  ['Applying database migrations', ['prisma', 'migrate', 'deploy']],
  ['Generating the Prisma client', ['prisma', 'generate']],
];

for (const [label, args] of steps) {
  process.stdout.write(`[prepare] ${label}… `);
  // One command string (no user input in it), so Windows can resolve npx.cmd through the shell.
  const r = spawnSync(`npx ${args.join(' ')}`, { shell: true, encoding: 'utf8' });
  if (r.status === 0) {
    process.stdout.write('done\n');
    continue;
  }
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-6).join('\n');
  const locked = /EPERM|operation not permitted/i.test(output);
  process.stdout.write('failed\n');
  console.warn(
    locked
      ? '[prepare] The Prisma engine file is in use: another nepse-api process is probably running. Stop it and start again to finish this step.'
      : `[prepare] ${output}`,
  );
}
