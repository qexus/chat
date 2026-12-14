'use strict';
window.qexusPush = function(api) {
  const button = document.getElementById('pushToggle');
  const info = document.getElementById('pushInfo');
  if (!button || !info) return;
  let registration, key, subscription, active = false, generation = 0;
  const message = value => {
    info.textContent = value;
    info.hidden = !value;
  };
  function normalizeKey(s) {
    const raw = atob((s+'='.repeat((4-s.length%4)%4)).replace(/-/g,'+').replace(/_/g,'/'));
    return Uint8Array.from(raw,ch => ch.charCodeAt(0));
  }
  function render() {
    button.textContent = active ? 'Отключить уведомления' : 'Включить уведомления';
    button.hidden = !registration || !key;
  }
  const isAppleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standAlone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  button.addEventListener('click', async () => {
    if (button.disabled || !registration || !key) return;
    button.disabled = true;
    const mine = generation;
    try {
      if (active) {
        await api('push/unsubscribe',{});
        active = false;
        if (subscription) await subscription.unsubscribe().catch(() => {});
        subscription = null;
        message('Уведомления отключены на этом устройстве.');
      } else {
        if (Notification.permission === 'denied') {
          message('Разреши уведомления для QEXUS в настройках устройства или браузера.');
          return;
        }
        // Start subscription within the click. No background permission prompts.
        const make = subscription ? Promise.resolve(subscription) :
          registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
        subscription = await make;
        if (mine !== generation) {
          await subscription.unsubscribe().catch(() => {});
          return;
        }
        await api('push/subscribe',subscription.toJSON());
        active = true;
        message('Уведомления включены на этом устройстве.');
      }
    } catch (err) {
      if (Notification.permission === 'denied') message('Уведомления не разрешены в настройках устройства.');
      else message(err?.name === 'Error' && err.message ? err.message : 'Не удалось настроить уведомления. Попробуй ещё раз.');
    } finally { button.disabled = false; render(); }
  });
  return {
    async ready() {
      const mine = ++generation;
      if (isAppleMobile && !standAlone) {
        message('На iPhone: Safari → Поделиться → На экран «Домой». Открой чат через эту иконку и включи уведомления.');
        return;
      }
      if (!('Notification' in window) || !('PushManager' in window) || !('serviceWorker' in navigator)) {
        message('Этот браузер не поддерживает пуш-уведомления.');
        return;
      }
      try {
        const [status] = await Promise.all([api('push/status'),navigator.serviceWorker.register('/sw.js',{updateViaCache:'none'})]);
        if (!status.available || !status.publicKey || mine !== generation) return;
        registration = await navigator.serviceWorker.ready;
        subscription = await registration.pushManager.getSubscription();
        if (mine !== generation) return;
        key = normalizeKey(status.publicKey);
        active = !!subscription && status.hasSubscription && Notification.permission === 'granted';
        render();
      } catch {
        message('Не удалось открыть настройки уведомлений.');
      }
    },
    async end() {
      ++generation;
      active = false;
      if (subscription) {
        // Server logout already revoked it. Don't hold the UI if a browser provider is slow.
        void subscription.unsubscribe().catch(() => {});
      }
      subscription = null;
      button.hidden = true;
      if (registration) {
        void registration.getNotifications({tag:'qexus-inbox'}).then(
          items => items.forEach(item => item.close())).catch(() => {});
      }
    }
  };
};

