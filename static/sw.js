'use strict';
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('QEXUS Messenger',{
    body:'Новое сообщение. Открой чат, чтобы его прочитать.',
    tag:'qexus-inbox', icon:'/icon.svg'
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL('/',self.location.origin).href;
    const list = await self.clients.matchAll({type:'window',includeUncontrolled:true});
    const app = list.find(client => new URL(client.url).origin === self.location.origin);
    if (app) return app.focus();
    return self.clients.openWindow(target);
  })());
});

