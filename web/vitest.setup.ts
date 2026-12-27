import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// 没有开 vitest 的全局函数，Testing Library 不会自己清理渲染结果
afterEach(cleanup)
