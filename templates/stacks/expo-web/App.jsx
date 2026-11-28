// SPDX-License-Identifier: Apache-2.0
import { useState } from 'react'
import { Pressable, Text, View } from 'react-native'

export default function App() {
  const [count, setCount] = useState(0)
  return (
    <View>
      <Text role="heading" aria-level={1}>Welcome to hermitbox</Text>
      <Pressable role="button" onPress={() => setCount((value) => value + 1)}>
        <Text>Clicks: {count}</Text>
      </Pressable>
    </View>
  )
}
