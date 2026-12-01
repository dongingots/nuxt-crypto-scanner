export default defineNuxtConfig({
  compatibilityDate: "2025-07-15",
  buildDir: ".nuxt-build",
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
