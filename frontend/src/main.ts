import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import { initSync } from '@/services/sync-service'
import './styles/global.css'

const app = createApp(App)
app.use(router)
app.mount('#app')
initSync().catch(() => {})
