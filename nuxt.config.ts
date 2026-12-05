export default defineNuxtConfig({
  compatibilityDate: "2025-07-15",
  buildDir: ".nuxt-build",
  // Keep the development entry point local; Nitro's worker transport itself
  // is an IPC socket and does not retain the browser TCP peer address.
  devServer: { host: "127.0.0.1" },
  devtools: { enabled: true },
  modules: ["@nuxtjs/tailwindcss"],
  css: ["~/assets/css/main.css"],
  typescript: { strict: true },
  app: {
    head: {
      title: "Bybit Altcoin Scanner",
      meta: [
        { name: "theme-color", content: "#080b11" },
        {
          name: "description",
          content: "On-demand Bybit USDT perpetual market scanner",
        },
      ],
    },
  },
});
