import { setTimeout as pause } from 'node:timers/promises';

export async function dockerTransfer(execute, args, sleep = pause) {
  for (let attempt = 1; ; attempt++) {
    try {
      return execute('docker', args);
    } catch (error) {
      if (attempt === 3) throw error;
      console.warn(`Docker ${args[0]} attempt ${attempt} failed for ${args.at(-1)}. Retrying in 20 seconds.`);
      await sleep(20_000);
    }
  }
}
