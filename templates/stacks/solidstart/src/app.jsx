// SPDX-License-Identifier: Apache-2.0
import { createSignal } from 'solid-js'

export default function App() {
  const [count, setCount] = createSignal(0)
  return (
    <main>
      <h1>Welcome to hermitbox</h1>
      <button type="button" onClick={() => setCount((value) => value + 1)}>Clicks: {count()}</button>
    </main>
  )
}
