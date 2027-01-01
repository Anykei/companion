import { createApp } from 'vue';
import App from './App.vue';
import './main.css';

if (import.meta.env.DEV && new URLSearchParams(location.search).has('edge-lab')) {
  void import('./EdgeLab.vue').then(({ default: EdgeLab }) => createApp(EdgeLab).mount('#app'));
} else {
  createApp(App).mount('#app');
}
