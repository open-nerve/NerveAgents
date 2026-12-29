import { homeDir } from '../config/config.js'
import { recentLogs } from '../service/logging.js'
import type { CliIO } from './main.js'

export async function logs(io: CliIO): Promise<number> {
  try {
    const lines = recentLogs(homeDir(process.env))
    io.stdout(lines.length ? lines.join('\n') + '\n' : 'No log entries yet.\n')
    return 0
  } catch {
    io.stderr('Cannot read edge.log. Check the permissions of the log files.\n')
    return 2
  }
}
