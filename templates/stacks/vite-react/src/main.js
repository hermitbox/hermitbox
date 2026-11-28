// SPDX-License-Identifier: Apache-2.0
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'

createRoot(document.getElementById('app')).render(createElement(App))
