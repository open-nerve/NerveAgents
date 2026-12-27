import process from 'node:process'

/** 只放编号、种类、代码、数量。对话内容、命令、标题、改动的路径、agent 的报错都不能进日志 */
export type Fields = Record<string, string | number | boolean | undefined>

type Write = (message: string, fields?: Fields) => void

export interface Logger {
  info: Write
  warn: Write
  error: Write
}

/** 每条一行 JSON */
export function createLogger(
  output: (line: string) => void = (line) => void process.stderr.write(line),
): Logger {
  const at =
    (level: string): Write =>
    (message, fields) =>
      output(`${JSON.stringify({ time: new Date().toISOString(), level, message, ...fields })}\n`)
  return { info: at('info'), warn: at('warn'), error: at('error') }
}
