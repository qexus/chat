'use strict';
(() => {
  const $ = id => document.getElementById(id);
  function node(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }
  const statusName = {online:'В сети', away:'Отошёл', offline:'Не в сети'};
  let user = null, peer = null, cursor = 0, timer, polling = false, again = false;
  let previous = null, previousRequests = null, sound = false, audio;
  const drafts = new Map();
  const inviteCode = $('inviteCode');
  let ticket = null, ticketFor = 0;
  async function signupTicket() {
    ticketFor = Date.now();
    const next = await api('signup');
    ticket = next;
    inviteCode.closest('label').hidden = next.open || !!inviteCode.value;
    $('signupHint').hidden = !next.open;
    return next;
  }
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function solve(proof) {
    const utf8 = new TextEncoder();
    for (let start = 0; start < 262144; start += 64) {
      const batch = await Promise.all(Array.from({length:64},(_,offset) => {
        const work = String(start+offset);
        return crypto.subtle.digest('SHA-256',utf8.encode(proof+':'+work))
          .then(hash => ({work,bytes:new Uint8Array(hash)}));
      }));
      const found = batch.find(({bytes}) => bytes[0]===0 && bytes[1]<16);
      if (found) return found.work;
    }
    throw Error('Не удалось пройти проверку. Попробуй ещё раз.');
  }
  function readInvite() {
    const token = new URLSearchParams(location.hash.slice(1)).get('invite');
    if (!token) return;
    history.replaceState(null, '', location.pathname);
    inviteCode.value = token;
    inviteCode.closest('label').hidden = true;
  }
  readInvite();
  window.addEventListener('hashchange', readInvite);

  async function api(path, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let response, result;
    try {
      response = await fetch('/api/' + path, {
        credentials:'same-origin', mode:'same-origin', referrerPolicy:'same-origin', cache:'no-store',
        signal:controller.signal,
        headers:{...(user ? {'X-Qexus-UIN':String(user.uin)} : {}),
          ...(body === undefined ? {} : {'Content-Type':'application/json'})},
        ...(body === undefined ? {} : {
          method:'POST', body:JSON.stringify(body)
        })
      });
      result = await response.json();
    } catch {
      throw Error('Сервер не ответил. Проверь подключение.');
    } finally { clearTimeout(timeout); }
    if (!response.ok) {
      if (response.status === 401 && user) {
        location.reload();
        throw Error('Войди снова.');
      }
      throw Error(result.error || 'Не удалось выполнить запрос.');
    }
    return result;
  }
  const pushes = window.qexusPush?.(api);
  const tell = text => { $('notice').textContent = text; };
  const authError = text => { $('authError').textContent = text; };
  function step(id) {
    for (const name of ['choose','register','login','registering','success']) {
      $(name).hidden = id !== name;
    }
    authError('');
    if (id === 'register') $('nick').focus();
    if (id === 'login') $('uin').focus();
  }
  // Disable only the triggering control, not the editable fields.
  function action(id, handler, error = tell) {
    const el = $(id);
    const form = el.tagName === 'FORM';
    const button = form ? el.querySelector('button[type=submit],input[type=submit],button:not([type])') : el;
    el.addEventListener(form ? 'submit' : 'click', async event => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      error('');
      try { await handler(); }
      catch (err) { error(err.message); }
      finally { button.disabled = false; }
    });
  }
  action('choose', async () => {
    const next = new FormData($('choose')).get('mode') === 'login' ? 'login' : 'register';
    step(next);
    if (next === 'register') await signupTicket();
  }, authError);
  document.querySelectorAll('.back').forEach(button => button.onclick = () => step('choose'));
  action('register', async () => {
    const nick = $('nick').value.trim(), password = $('password').value;
    if (!nick) throw Error('Укажи ник.');
    if (password !== $('confirm').value) throw Error('Пароли не совпадают.');
    let invite = inviteCode.value.trim();
    if (invite.includes('#invite=')) invite = new URLSearchParams(invite.split('#')[1]).get('invite');
    step('registering');
    try {
      if (!ticket || Date.now()-ticketFor>540000) await signupTicket();
      if (!ticket.open && !invite) throw Error('Открой ссылку-приглашение от друга.');
      const guard = {};
      if (ticket.open) {
        guard.proof = ticket.proof;
        guard.work = await solve(ticket.proof);
        guard.company = $('company').value;
        await pause(Math.max(0,2350-(Date.now()-ticketFor)));
      }
      ticket = null;
      const data = await api('register', {invite, nick, password, ...guard});
      user = data.user;
      $('register').reset();
      $('issued').textContent = user.uin;
      if ($('issuedNick')) $('issuedNick').textContent = user.nick;
      step('success');
      $('finish').focus();
    } catch (err) {
      step('register');
      if ($('signupHint').hidden && !inviteCode.value) inviteCode.closest('label').hidden = false;
      throw err;
    }
  }, authError);
  action('login', async () => {
    const data = await api('login', {uin:Number($('uin').value), password:$('loginPassword').value});
    $('login').reset();
    enter(data.user,data.admin);
  }, authError);
  action('finish', () => enter(user), authError);
  let adminAfter = null, adminRequest = 0;
  async function loadAdmin(append = false) {
    const seq = ++adminRequest;
    $('adminMore').hidden = true;
    if (!append) $('adminRows').replaceChildren();
    $('adminSummary').textContent = 'Обновляю…';
    try {
      const result = await api('admin/overview?after=' + (append ? adminAfter : 0) +
        '&online=' + ($('adminOnline').checked ? '1' : '0'));
      if (seq !== adminRequest || !$('adminPanel').open) return;
      $('adminSummary').textContent = 'Зарегистрировано: ' + result.accounts.registered +
        ' · Активны сейчас: ' + result.accounts.online;
      $('adminVisits').textContent = 'Посещения: ' + result.visits.today + ' сегодня · ' +
        result.visits.week + ' за 7 дней · ' + result.visits.total + ' всего';
      const labels = {online:'В сети', away:'Отошёл', offline:'Не в сети'};
      for (const row of result.users) {
        const tr = document.createElement('tr');
        for (const value of [row.uin,row.nick,labels[row.status] || labels.offline]) {
          const td = document.createElement('td');
          td.textContent = value;
          tr.append(td);
        }
        $('adminRows').append(tr);
      }
      adminAfter = result.next;
      $('adminMore').hidden = !adminAfter;
    } catch (err) {
      if (seq === adminRequest) $('adminSummary').textContent = err.message;
    }
  }
  $('adminOpen').onclick = () => {
    $('adminPanel').showModal();
    loadAdmin();
  };
  $('adminReload').onclick = () => loadAdmin();
  $('adminOnline').onchange = () => loadAdmin();
  $('adminMore').onclick = () => { if (adminAfter) loadAdmin(true); };
  function countVisit() {
    const key = 'qexus:last-tab-visit';
    const now = Date.now();
    try { if (now - Number(sessionStorage.getItem(key)) < 1800000) return; } catch {}
    api('visit', {}).then(() => {
      try { sessionStorage.setItem(key,String(now)); } catch {}
    }).catch(() => {});
  }
  countVisit();
  function enter(account, admin = false) {
    user = account;
    $('wizard').hidden = true;
    pushes?.ready();
    $('messenger').hidden = false;
    $('messenger').dataset.pane = 'contacts';
    $('myNick').textContent = account.nick;
    $('myUin').textContent = account.uin;
    $('adminOpen').hidden = !admin;
    $('status').value = account.status === 'away' ? 'away' : 'online';
    poll();
  }
  action('logout', async () => {
    await api('logout', {});
    await pushes?.end();
    location.reload();
  });
  $('status').onchange = async event => {
    const select = event.target;
    select.disabled = true;
    try {
      await api('status', {status:select.value});
      user.status = select.value;
      tell('');
    } catch (err) {
      select.value = user.status;
      tell(err.message);
    } finally { select.disabled = false; }
  };
  const share = $('share');
  action('invite', async () => {
    if (!share.hidden) {
      share.hidden = true;
      $('invite').textContent = 'Скопировать приглашение';
      share.value = '';
      return;
    }
    const {invite} = await api('invites', {});
    share.value = location.origin + '/#invite=' + encodeURIComponent(invite);
    share.hidden = false;
    $('invite').textContent = 'Скрыть ссылку';
    share.focus();
    share.select();
    try {
      await navigator.clipboard.writeText(share.value);
      tell('Одноразовая ссылка скопирована. Отправь её другу.');
    } catch { tell('Скопируй одноразовую ссылку и отправь другу.'); }
  });
  share.onclick = () => share.select();

  function chime() {
    if (!sound || !audio || audio.state !== 'running') return;
    const t = audio.currentTime;
    for (const [offset, hz] of [[0, 740], [.115, 554]]) {
      const tone = audio.createOscillator(), volume = audio.createGain();
      tone.frequency.value = hz;
      volume.gain.setValueAtTime(0, t + offset);
      volume.gain.linearRampToValueAtTime(.08, t + offset + .01);
      volume.gain.exponentialRampToValueAtTime(.0001, t + offset + .2);
      tone.connect(volume).connect(audio.destination);
      tone.start(t + offset);
      tone.stop(t + offset + .21);
    }
  }
  function updateSound() {
    $('sound').textContent = sound ? 'Звук: вкл.' : 'Звук: выкл.';
    $('sound').setAttribute('aria-pressed', String(sound));
  }
  updateSound();
  action('sound', async () => {
    if (!sound) {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) throw Error('Браузер не поддерживает звук.');
      audio ||= new Context();
      await audio.resume();
    }
    sound = !sound;
    updateSound();
    chime();
  });
  function selectPeer(uin) {
    if (peer != null) drafts.set(peer, $('message').value);
    peer = uin;
    $('messenger').dataset.pane = peer == null ? 'contacts' : 'chat';
    $('chat').hidden = peer == null;
    $('empty').hidden = peer != null;
    $('history').replaceChildren();
    $('message').value = drafts.get(peer) || '';
    cursor = 0;
    if (previous) renderContacts(previous);
    poll();
  }
  $('toContacts').onclick = () => selectPeer(null);
  action('add', async () => {
    const uin = Number($('contactUin').value);
    const result = await api('contacts', {uin});
    $('add').reset();
    if (result.connected) selectPeer(uin);
    else { tell('Если номер существует, друг получит запрос.'); poll(); }
  });
  function renderRequests(rows) {
    const panel = $('contactRequests');
    panel.hidden = !rows.length;
    const items = rows.map(({uin,nick}) => {
      const row = node('div','requestRow');
      row.append(node('span','requestName',nick+' · '+uin));
      for (const [label, accept] of [['Принять',true],['Отклонить',false]]) {
        const button = node('button','',label);
        button.type = 'button';
        button.onclick = async () => {
          button.disabled = true;
          try {
            await api('contacts/respond',{uin,accept});
            if (accept) selectPeer(uin);
            else poll();
          } catch (err) { tell(err.message); poll(); }
          finally { button.disabled = false; }
        };
        row.append(button);
      }
      return row;
    });
    panel.replaceChildren(...items);
  }
  function renderContacts(rows) {
    const list = $('contacts');
    const selected = rows.find(x => x.uin === peer);
    $('peerName').textContent = selected ? selected.nick : peer || '';
    $('peerStatus').textContent = selected ? statusName[selected.status] + ' · ' + selected.uin : '';
    $('peerStatus').dataset.status = selected?.status || 'offline';
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.uin : null;
    const items = rows.map(contact => {
      const active = peer === contact.uin;
      const item = node('button', active ? 'contact active' : 'contact');
      item.type = 'button';
      item.dataset.status = contact.status;
      item.dataset.uin = contact.uin;
      item.setAttribute('aria-pressed', String(active));
      const dot = node('i', 'dot');
      dot.dataset.status = contact.status;
      item.append(dot, node('b','name',contact.nick),
        node('small','meta uin',contact.uin + ' · ' + statusName[contact.status]));
      if (!active && contact.unread) item.append(node('span','badge unread',contact.unread));
      item.onclick = () => { if (!active) selectPeer(contact.uin); };
      return item;
    });
    if (!items.length) items.push(node('p','hint','Здесь появятся друзья. Добавь контакт по UIN или отправь приглашение.'));
    list.replaceChildren(...items);
    if (focused) items.find(item => item.dataset.uin === focused)?.focus({preventScroll:true});
  }

  function appendMessages(rows) {
    const log = $('history');
    let scroll = !cursor || log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    let incoming = false;
    for (const msg of rows) {
      if (msg.id <= cursor) continue;
      cursor = msg.id;
      const mine = msg.from === user.uin;
      const article = node('article', mine ? 'msg out mine' : 'msg in');
      const header = node('header','');
      const date = new Date(msg.at);
      const stamp = node('time','',date.toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}));
      stamp.dateTime = date.toISOString();
      stamp.title = date.toLocaleString('ru-RU');
      header.append(node('b','',mine ? 'Вы' : $('peerName').textContent), stamp);
      article.append(header, node('p','',msg.text));
      log.append(article);
      if (mine) scroll = true;
      else incoming = true;
    }
    if (scroll) log.scrollTop = log.scrollHeight;
    return incoming;
  }
  action('compose', async () => {
    const target = peer, original = $('message').value, text = original.trim();
    if (!text || !target) return;
    await api('messages', {uin:target, text});
    if (peer === target && $('message').value === original) $('message').value = '';
    if (drafts.get(target) === original) drafts.delete(target);
    // Read via cursor, never optimistically insert: no missed intervening messages.
    poll();
  });
  $('message').onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      $('compose').requestSubmit();
    }
  };

  const unavailable = 'Связь прервалась. Переподключение…';
  async function poll() {
    clearTimeout(timer);
    if (!user || $('messenger').hidden || document.hidden) return;
    if (polling) { again = true; return; }
    polling = true;
    let delay = 2500;
    try {
      const {contacts,requests=[]} = await api('contacts');
      if (JSON.stringify(previousRequests) !== JSON.stringify(requests)) renderRequests(requests);
      previousRequests = requests;
      const oldUnread = new Map(previous?.map(c => [c.uin,c.unread]));
      let beep = !!previous && contacts.some(c => c.uin !== peer && c.unread > (oldUnread.get(c.uin) || 0));
      if (JSON.stringify(previous) !== JSON.stringify(contacts)) renderContacts(contacts);
      previous = contacts;
      const target = peer;
      if (target != null) {
        const fresh = !cursor;
        for (let page = 0; page < 5; page++) {
          const {messages} = await api('messages?uin=' + target + '&after=' + cursor);
          if (peer !== target) break;
          if (appendMessages(messages) && (!fresh || contacts.some(c => c.uin === target && c.unread))) beep = true;
          if (messages.length < 100) break;
          if (page === 4) again = true;
        }
      }
      if (beep) chime();
      if ($('notice').textContent === unavailable) tell('');
    } catch (err) {
      tell(unavailable);
      delay = 6000;
    } finally {
      polling = false;
      timer = setTimeout(poll, again ? 0 : delay);
      again = false;
    }
  }
  document.addEventListener('visibilitychange', poll);
  window.addEventListener('online', poll);
  const choice = $('choose').querySelector('button[type=submit],input[type=submit],button:not([type])');
  choice.disabled = true;
  api('me').then(({user,admin}) => { if (user) enter(user,admin); })
    .catch(err => authError(err.message)).finally(() => { choice.disabled = false; });
})();
