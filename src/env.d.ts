/// <reference types="astro/client" />
/// <reference types="@astrojs/cloudflare" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<any, any, any>;
  export default component;
}

interface Env {
  R2_BUCKET: R2Bucket;
}

declare namespace App {
  interface Locals {
    runtime: {
      env: Env;
    };
  }
}
