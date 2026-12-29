// 设计第 13 节的“回合和审批”，一行一个测试
import { expect } from 'vitest'
import { say } from '../../edge/test/edge-helpers.js'
import { scene } from '../helpers/stack.js'

scene(
  '正常完成一个带工具调用的回合',
  {
    scenario: {
      turns: [
        [
          say('m1', '先看', '一下目录'),
          {
            ...{ do: 'tool', id: 'tool-1', kind: 'execute', titles: ['ls'], status: 'completed' },
            command: { command: 'ls', cwd: '/tmp' },
          },
          say('m2', '看完了'),
        ],
      ],
    },
  },
  async ({ api, newSession }) => {
    const { id } = await newSession()
    const { turnId } = await api.prompt(id, '看看这个目录')
    const usage = { inputTokens: 20, outputTokens: 10, totalTokens: 30 }
    expect(await api.ended(id, turnId)).toMatchObject({ reason: 'completed', usage })
    expect(await api.texts(id)).toEqual(['先看一下目录', '看完了'])
  },
)
