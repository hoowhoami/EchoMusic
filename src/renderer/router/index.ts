import { createRouter, createWebHashHistory } from 'vue-router';
import { routes } from './routes';
import { createMainRouteGuard } from './guards';

const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

router.beforeEach(createMainRouteGuard());

export default router;
