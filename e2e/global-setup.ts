import { execSync } from 'child_process';

export default function globalSetup() {
  if (process.env.E2E_SKIP_BUILD) return;
  execSync('npm run build:full', { cwd: '../extension', stdio: 'inherit' });
}
