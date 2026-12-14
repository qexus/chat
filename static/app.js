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
    initSoundPack(account.uin);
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


// ICQ Desktop incoming-message WAV (included byte-for-byte as Base64).
// Source: https://github.com/mail-ru-im/im-desktop/blob/78924d804fc38a5746a073d5bdb71c1c4cc97780/products/icq/app/resources/sounds/incoming.wav
// Copyright (C) 2016 ICQ LLC (Mail.Ru Group). Apache License, Version 2.0.
// SHA-256: 6060dfb8fc8fdc1b58bd9482f57c491a3b73a61f4289dbc8d2b5c7d4d54f406f
// The ICQ name indicates the source of the recording only. Chat is not affiliated with ICQ.
// 
// #NOTICE
// 
// **Copyright 2016 ICQ LLC(Mail.Ru Group) Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0 Unless required by applicable law or agreed to in writing, softwaredistributed under the License is distributed on an "AS IS" BASIS,WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.**
// 
// Most libraries in the following directories made by other people and organizations and licensed in different ways:
// 
// * [libcurl MIT/X]
// * [FFmpeg LGPL 2.1 or later]
// * [ Boost Software License]
// * [OpenSSL License]
// * [Rapidjson MIT license]
// * [OpenAl GNU LGPL]
// * [zlib License]
// * [Sparkle MiT]
// * [Qt LGPLv3]
// * [rlottie MIT License]
// * [VirtualDesktopAccessor MIT]
//  
// 
// [libcurl MIT/X]: <https://curl.haxx.se/docs/copyright.html>
// [FFmpeg LGPL 2.1 or later]: <https://www.ffmpeg.org/legal.html>
// [ Boost Software License]: <http://www.boost.org/users/license.html>
// [OpenSSL License]: <https://www.openssl.org/source/license.html>
// [Rapidjson MIT license]: <http://rapidjson.org/md_doc_faq.html>
// [OpenAl GNU LGPL]: <http://wwww.openal.org/al_osx/>
// [zlib License]: <http://www.zlib.net/zlib_license.html>
// [Sparkle MiT]: <https://sparkle-project.org/>
// [Qt LGPLv3]: <http://www.qt.io/licensing/>
// [rlottie MIT License]: <https://github.com/Samsung/rlottie/blob/master/COPYING>
// [VirtualDesktopAccessor MIT] <https://github.com/Ciantic/VirtualDesktopAccessor/blob/master/LICENSE.txt>
// 
//                                  Apache License
//                            Version 2.0, January 2004
//                         http://www.apache.org/licenses/
// 
//    TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION
// 
//    1. Definitions.
// 
//       "License" shall mean the terms and conditions for use, reproduction,
//       and distribution as defined by Sections 1 through 9 of this document.
// 
//       "Licensor" shall mean the copyright owner or entity authorized by
//       the copyright owner that is granting the License.
// 
//       "Legal Entity" shall mean the union of the acting entity and all
//       other entities that control, are controlled by, or are under common
//       control with that entity. For the purposes of this definition,
//       "control" means (i) the power, direct or indirect, to cause the
//       direction or management of such entity, whether by contract or
//       otherwise, or (ii) ownership of fifty percent (50%) or more of the
//       outstanding shares, or (iii) beneficial ownership of such entity.
// 
//       "You" (or "Your") shall mean an individual or Legal Entity
//       exercising permissions granted by this License.
// 
//       "Source" form shall mean the preferred form for making modifications,
//       including but not limited to software source code, documentation
//       source, and configuration files.
// 
//       "Object" form shall mean any form resulting from mechanical
//       transformation or translation of a Source form, including but
//       not limited to compiled object code, generated documentation,
//       and conversions to other media types.
// 
//       "Work" shall mean the work of authorship, whether in Source or
//       Object form, made available under the License, as indicated by a
//       copyright notice that is included in or attached to the work
//       (an example is provided in the Appendix below).
// 
//       "Derivative Works" shall mean any work, whether in Source or Object
//       form, that is based on (or derived from) the Work and for which the
//       editorial revisions, annotations, elaborations, or other modifications
//       represent, as a whole, an original work of authorship. For the purposes
//       of this License, Derivative Works shall not include works that remain
//       separable from, or merely link (or bind by name) to the interfaces of,
//       the Work and Derivative Works thereof.
// 
//       "Contribution" shall mean any work of authorship, including
//       the original version of the Work and any modifications or additions
//       to that Work or Derivative Works thereof, that is intentionally
//       submitted to Licensor for inclusion in the Work by the copyright owner
//       or by an individual or Legal Entity authorized to submit on behalf of
//       the copyright owner. For the purposes of this definition, "submitted"
//       means any form of electronic, verbal, or written communication sent
//       to the Licensor or its representatives, including but not limited to
//       communication on electronic mailing lists, source code control systems,
//       and issue tracking systems that are managed by, or on behalf of, the
//       Licensor for the purpose of discussing and improving the Work, but
//       excluding communication that is conspicuously marked or otherwise
//       designated in writing by the copyright owner as "Not a Contribution."
// 
//       "Contributor" shall mean Licensor and any individual or Legal Entity
//       on behalf of whom a Contribution has been received by Licensor and
//       subsequently incorporated within the Work.
// 
//    2. Grant of Copyright License. Subject to the terms and conditions of
//       this License, each Contributor hereby grants to You a perpetual,
//       worldwide, non-exclusive, no-charge, royalty-free, irrevocable
//       copyright license to reproduce, prepare Derivative Works of,
//       publicly display, publicly perform, sublicense, and distribute the
//       Work and such Derivative Works in Source or Object form.
// 
//    3. Grant of Patent License. Subject to the terms and conditions of
//       this License, each Contributor hereby grants to You a perpetual,
//       worldwide, non-exclusive, no-charge, royalty-free, irrevocable
//       (except as stated in this section) patent license to make, have made,
//       use, offer to sell, sell, import, and otherwise transfer the Work,
//       where such license applies only to those patent claims licensable
//       by such Contributor that are necessarily infringed by their
//       Contribution(s) alone or by combination of their Contribution(s)
//       with the Work to which such Contribution(s) was submitted. If You
//       institute patent litigation against any entity (including a
//       cross-claim or counterclaim in a lawsuit) alleging that the Work
//       or a Contribution incorporated within the Work constitutes direct
//       or contributory patent infringement, then any patent licenses
//       granted to You under this License for that Work shall terminate
//       as of the date such litigation is filed.
// 
//    4. Redistribution. You may reproduce and distribute copies of the
//       Work or Derivative Works thereof in any medium, with or without
//       modifications, and in Source or Object form, provided that You
//       meet the following conditions:
// 
//       (a) You must give any other recipients of the Work or
//           Derivative Works a copy of this License; and
// 
//       (b) You must cause any modified files to carry prominent notices
//           stating that You changed the files; and
// 
//       (c) You must retain, in the Source form of any Derivative Works
//           that You distribute, all copyright, patent, trademark, and
//           attribution notices from the Source form of the Work,
//           excluding those notices that do not pertain to any part of
//           the Derivative Works; and
// 
//       (d) If the Work includes a "NOTICE" text file as part of its
//           distribution, then any Derivative Works that You distribute must
//           include a readable copy of the attribution notices contained
//           within such NOTICE file, excluding those notices that do not
//           pertain to any part of the Derivative Works, in at least one
//           of the following places: within a NOTICE text file distributed
//           as part of the Derivative Works; within the Source form or
//           documentation, if provided along with the Derivative Works; or,
//           within a display generated by the Derivative Works, if and
//           wherever such third-party notices normally appear. The contents
//           of the NOTICE file are for informational purposes only and
//           do not modify the License. You may add Your own attribution
//           notices within Derivative Works that You distribute, alongside
//           or as an addendum to the NOTICE text from the Work, provided
//           that such additional attribution notices cannot be construed
//           as modifying the License.
// 
//       You may add Your own copyright statement to Your modifications and
//       may provide additional or different license terms and conditions
//       for use, reproduction, or distribution of Your modifications, or
//       for any such Derivative Works as a whole, provided Your use,
//       reproduction, and distribution of the Work otherwise complies with
//       the conditions stated in this License.
// 
//    5. Submission of Contributions. Unless You explicitly state otherwise,
//       any Contribution intentionally submitted for inclusion in the Work
//       by You to the Licensor shall be under the terms and conditions of
//       this License, without any additional terms or conditions.
//       Notwithstanding the above, nothing herein shall supersede or modify
//       the terms of any separate license agreement you may have executed
//       with Licensor regarding such Contributions.
// 
//    6. Trademarks. This License does not grant permission to use the trade
//       names, trademarks, service marks, or product names of the Licensor,
//       except as required for reasonable and customary use in describing the
//       origin of the Work and reproducing the content of the NOTICE file.
// 
//    7. Disclaimer of Warranty. Unless required by applicable law or
//       agreed to in writing, Licensor provides the Work (and each
//       Contributor provides its Contributions) on an "AS IS" BASIS,
//       WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
//       implied, including, without limitation, any warranties or conditions
//       of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
//       PARTICULAR PURPOSE. You are solely responsible for determining the
//       appropriateness of using or redistributing the Work and assume any
//       risks associated with Your exercise of permissions under this License.
// 
//    8. Limitation of Liability. In no event and under no legal theory,
//       whether in tort (including negligence), contract, or otherwise,
//       unless required by applicable law (such as deliberate and grossly
//       negligent acts) or agreed to in writing, shall any Contributor be
//       liable to You for damages, including any direct, indirect, special,
//       incidental, or consequential damages of any character arising as a
//       result of this License or out of the use or inability to use the
//       Work (including but not limited to damages for loss of goodwill,
//       work stoppage, computer failure or malfunction, or any and all
//       other commercial damages or losses), even if such Contributor
//       has been advised of the possibility of such damages.
// 
//    9. Accepting Warranty or Additional Liability. While redistributing
//       the Work or Derivative Works thereof, You may choose to offer,
//       and charge a fee for, acceptance of support, warranty, indemnity,
//       or other liability obligations and/or rights consistent with this
//       License. However, in accepting such obligations, You may act only
//       on Your own behalf and on Your sole responsibility, not on behalf
//       of any other Contributor, and only if You agree to indemnify,
//       defend, and hold each Contributor harmless for any liability
//       incurred by, or claims asserted against, such Contributor by reason
//       of your accepting any such warranty or additional liability.
// 
//    END OF TERMS AND CONDITIONS
// 
//    APPENDIX: How to apply the Apache License to your work.
// 
//       To apply the Apache License to your work, attach the following
//       boilerplate notice, with the fields enclosed by brackets "[]"
//       replaced with your own identifying information. (Don't include
//       the brackets!)  The text should be enclosed in the appropriate
//       comment syntax for the file format. We also recommend that a
//       file or class name and description of purpose be included on the
//       same "printed page" as the copyright notice for easier
//       identification within third-party archives.
// 
//    Copyright [yyyy] [name of copyright owner]
// 
//    Licensed under the Apache License, Version 2.0 (the "License");
//    you may not use this file except in compliance with the License.
//    You may obtain a copy of the License at
// 
//        http://www.apache.org/licenses/LICENSE-2.0
// 
//    Unless required by applicable law or agreed to in writing, software
//    distributed under the License is distributed on an "AS IS" BASIS,
//    WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
//    See the License for the specific language governing permissions and
//    limitations under the License.
// 
  const defaultIncomingWav = 'UklGRtIWAQBXQVZFZm10IBAAAAABAAIARKwAABCxAgAEABAAZGF0YUgWAQAAAAAAAAAAAAMAAwAAAAAAAAAAAAIAAgD+//7/AgACAAAAAAAAAAAAAQABAAEAAQD/////AAAAAAEAAQD9//3/AQABAAEAAQABAAEAAQABAAMAAwAAAAAAAAAAAAQABAAAAAAAAQABAAEAAQAEAAQAAAAAAAMAAwACAAIAAQABAAQABAD+//7/AwADAAQABAD/////AQABAAEAAQAAAAAAAwADAP////8CAAIABAAEAP////8FAAUA/v/+/wIAAgAFAAUAAAAAAAEAAQACAAIAAwADAAEAAQABAAEAAQABAAMAAwABAAEABQAFAAEAAQD9//3/AgACAAQABAAEAAQA/f/9/wYABgABAAEAAQABAAEAAQAEAAQAAgACAP3//f8GAAYAAAAAAAMAAwAAAAAAAQABAAEAAQAAAAAAAQABAAEAAQABAAEA/f/9/wIAAgD/////AgACAP7//v8BAAEA/v/+//////8FAAUA+//7/wQABAD9//3//////wEAAQADAAMAAQABAP7//v8BAAEAAAAAAAEAAQD9//3/AAAAAP7//v8EAAQA/f/9//r/+v8AAAAAAQABAP7//v/6//r/BQAFAP////8DAAMA/P/8/wEAAQAAAAAAAAAAAAQABAD6//r/BwAHAP7//v8AAAAA/////wIAAgD9//3//////wYABgD+//7/AAAAAP3//f8HAAcA+P/4/wIAAgAAAAAA/P/8/wEAAQD/////BAAEAPj/+P8HAAcA+//7/wAAAAACAAIA/f/9///////7//v/BgAGAP7//v8BAAEA+v/6//////8BAAEA/v/+/wAAAAD/////AAAAAAIAAgADAAMA/P/8/wUABQD/////BAAEAP3//f8DAAMAAgACAP7//v8IAAgA+v/6/wEAAQD7//v/BgAGAPv/+/8AAAAAAAAAAP7//v8GAAYA+v/6/wYABgD4//j/AQABAP7//v8HAAcA/v/+//3//f8EAAQA+P/4/wcABwD8//z/AwADAPr/+v8HAAcA/v/+/wAAAAAEAAQA+f/5/wIAAgD9//3/BgAGAPb/9v8FAAUA9f/1/wYABgD9//3//////wcABwDx//H/CAAIAPr/+v8JAAkA8f/x/woACgD8//z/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AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHNtcGw8AAAAAAAAAAAAAACUWAAAPAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAACAAAEAAAAAAAAFUMAAAAAAAAAAAAATElTVBoAAABJTkZPSVNGVA0AAABGTCBTdHVkaW8gMTAAAA==';
  let defaultIncomingTrack;
  const soundEvents = Object.freeze({
    incoming:'Входящее сообщение', online:'Контакт в сети', request:'Запрос в контакты',
    sent:'Сообщение отправлено', startup:'Включение звука'
  });
  const wavAliases = new Map(Object.entries({
    message:'incoming', incoming:'incoming', uhoh:'incoming', oh:'incoming',
    online:'online', onlinealert:'online', auth:'request', authorization:'request',
    msgsent:'sent', messagesent:'sent', sent:'sent', send:'sent', startup:'startup', start:'startup'
  }));
  const wavBuffers = new Map(), wavNames = new Map();
  let soundOwner = null, soundLoad = Promise.resolve(), soundDB, playingClip;
  function storage() {
    if (!soundDB) soundDB = new Promise((resolve,reject) => {
      const open = indexedDB.open('chat-personal-sounds',1);
      open.onupgradeneeded = () => open.result.createObjectStore('wav');
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(Error('Хранилище занято другой вкладкой.'));
      open.onsuccess = () => {
        const db = open.result;
        db.onversionchange = () => { db.close(); soundDB = null; };
        resolve(db);
      };
    }).catch(error => { soundDB = null; throw error; });
    return soundDB;
  }
  async function soundRecord(owner,event,operation,value) {
    const db = await storage();
    const tx = db.transaction('wav',operation === 'get' ? 'readonly' : 'readwrite');
    const key = owner + ':' + event;
    const s = tx.objectStore('wav');
    const req = operation === 'put' ? s.put(value,key) : operation === 'delete' ? s.delete(key) : s.get(key);
    return new Promise((resolve,reject) => {
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error || Error('Не удалось сохранить звук.'));
      tx.onerror = () => reject(tx.error || req.error);
    });
  }
  function getAudio() {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) throw Error('Браузер не поддерживает звук.');
    return audio ||= new Context();
  }
  async function readWav(blob) {
    if (!(blob instanceof Blob) || blob.size < 44 || blob.size > 1048576) throw Error('Нужен WAV до 1 МБ.');
    const bytes = await blob.arrayBuffer();
    const h = new DataView(bytes);
    if (h.getUint32(0) !== 0x52494646 || h.getUint32(8) !== 0x57415645) throw Error('Это не WAV.');
    const track = await getAudio().decodeAudioData(bytes);
    if (!Number.isFinite(track.duration) || track.duration <= 0 || track.duration > 10 ||
        track.numberOfChannels > 2) throw Error('Нужен моно или стерео WAV до 10 секунд.');
    return track;
  }
  function playClip(event) {
    const buffer = wavBuffers.get(event) || (event === 'incoming' ? defaultIncomingTrack : null);
    if (!buffer || !audio || audio.state !== 'running') return false;
    try { playingClip?.stop(); } catch {}
    const clip = audio.createBufferSource();
    const volume = audio.createGain();
    volume.gain.value = .65;
    clip.buffer = buffer;
    clip.connect(volume).connect(audio.destination);
    clip.onended = () => {
      clip.disconnect(); volume.disconnect();
      if (playingClip === clip) playingClip = null;
    };
    clip.start();
    playingClip = clip;
    return true;
  }
  function renderPack() {
    $('soundPackList').replaceChildren();
    for (const [event,label] of Object.entries(soundEvents)) {
      const name = wavNames.get(event);
      const row = node('li','',label + (name ? ': ' + name : ' — не задан'));
      if (name) {
        const play = node('button','','Прослушать');
        play.type = 'button';
        play.onclick = async () => {
          try {
            await getAudio().resume();
            if (!playClip(event)) throw Error('Не удалось воспроизвести.');
          } catch { $('soundPackStatus').textContent = 'Не удалось воспроизвести файл.'; }
        };
        const remove = node('button','','Удалить');
        remove.type = 'button';
        remove.onclick = async () => {
          try {
            await soundRecord(soundOwner,event,'delete');
            wavBuffers.delete(event); wavNames.delete(event);
            renderPack();
            $('soundPackStatus').textContent = 'Личный звук удалён с этого устройства.';
          } catch { $('soundPackStatus').textContent = 'Не удалось удалить звук.'; }
        };
        row.append(play,remove);
      }
      $('soundPackList').append(row);
    }
  }
  function initSoundPack(uin) {
    soundOwner = uin;
    wavBuffers.clear(); wavNames.clear();
    soundLoad = Promise.all(Object.keys(soundEvents).map(async event => {
      try {
        const record = await soundRecord(uin,event,'get');
        if (!record || typeof record.name !== 'string') return;
        const decoded = await readWav(record.file);
        if (soundOwner === uin) { wavBuffers.set(event,decoded); wavNames.set(event,record.name); }
      } catch {}
    }));
  }
  action('soundPackOpen', async () => {
    if (!$('soundPack').open) $('soundPack').showModal();
    await soundLoad;
    $('soundPackStatus').textContent = '';
    renderPack();
  });
  $('soundFiles').onchange = async () => {
    const input = $('soundFiles'), choice = $('soundEvent').value, owner = soundOwner;
    const files = Array.from(input.files || []);
    if (!files.length || owner == null) return;
    input.value = '';
    if (choice !== 'auto' && files.length !== 1) {
      $('soundPackStatus').textContent = 'Для одного события выбери один файл.';
      return;
    }
    input.disabled = true;
    let saved = 0, skipped = Math.max(0,files.length-20);
    try {
      await soundLoad;
      for (const file of files.slice(0,20)) {
        const event = choice === 'auto' ? wavAliases.get(file.name.toLowerCase().replace(/\.wav$/,'').replace(/[^a-z]/g,'')) : choice;
        if (!Object.hasOwn(soundEvents,event)) { skipped++; continue; }
        try {
          const decoded = await readWav(file);
          const name = file.name.slice(0,100);
          await soundRecord(owner,event,'put',{file,name});
          if (soundOwner === owner) { wavBuffers.set(event,decoded); wavNames.set(event,name); }
          saved++;
        } catch { skipped++; }
      }
      renderPack();
      $('soundPackStatus').textContent = 'Сохранено: ' + saved + (skipped ? ' · Пропущено: ' + skipped +
        '. Для незнакомого имени выбери событие вручную. Максимум: WAV до 1 МБ и 10 секунд.' : '');
    } finally { input.disabled = false; }
  };
  function chime(event = 'incoming') {
    if (!sound || !audio || audio.state !== 'running') return;
    if (playClip(event)) return;
    if (event !== 'incoming' && event !== 'startup') return;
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
      await getAudio().resume();
      await soundLoad;
      if (!wavBuffers.has('incoming') && !defaultIncomingTrack) {
        try {
          const original = Uint8Array.from(atob(defaultIncomingWav), c => c.charCodeAt(0));
          defaultIncomingTrack = await readWav(new Blob([original],{type:'audio/wav'}));
        } catch {}
      }
    }
    sound = !sound;
    updateSound();
    if (!sound) {
      try { playingClip?.stop(); } catch {}
    } else if (wavBuffers.has('startup')) chime('startup');
    else chime();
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
    chime('sent');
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
      const freshRequest = previousRequests && requests.some(r => !previousRequests.some(p => p.uin === r.uin));
      const cameOnline = previous && contacts.some(c => c.status !== 'offline' && previous.some(p => p.uin === c.uin && p.status === 'offline'));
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
      else if (freshRequest && wavBuffers.has('request')) chime('request');
      else if (cameOnline) chime('online');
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
