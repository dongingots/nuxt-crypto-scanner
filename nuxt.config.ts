export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  // Keep generated client/server assets inside this standalone app. Nuxt's
  // production fallback otherwise relocates buildDir into node_modules/.cache
  // when node_modules/.nuxt already exists, which is unreliable on Windows.
  buildDir: '.nuxt-build',
  devtools: { enabled: true },
  modules: ['@nuxtjs/tailwindcss'],
  css: ['~/assets/css/main.css'],
  typescript: { strict: true },
  nitro: { output: { dir: '.output' } },
  app: { head: { title: 'Bybit Altcoin Scanner', meta: [{ name: 'theme-color', content: '#080b11' }, { name: 'description', content: 'On-demand Bybit USDT perpetual market scanner' }] } },
})
