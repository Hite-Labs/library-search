(function () {
  'use strict';

  var API_URL = 'https://dashboard.showyourspark.com/api/portal';

  // Plan registry — the browser half of lib/memberstack.ts's PLAN_KEYS. One entry per
  // plan: its Memberstack id, the Webflow element ids/fields it controls, and whether the
  // member holds it. Adding a plan is an entry here plus the matching Webflow elements.
  //
  // Replaces a pair of module-level booleans that initTabs and gateAndLoad each branched on
  // separately, which is what made a third panel impossible without rewriting both.
  var PLANS = [
    {
      key: 'individual',
      planId: 'pln_individual-coaching-nkaa080g',
      panelId: 'portal-coaching',
      tabField: 'tab-individual',
      has: false
    },
    {
      key: 'cohort',
      planId: 'pln_cohort-qbab0892',
      panelId: 'portal-cohort',
      tabField: 'tab-cohort',
      has: false
    },
    {
      // The 21-day challenge. Unlike the two above, this plan is bought directly (or comes
      // bundled with the audio membership) rather than being attached when a coach enrols
      // someone — so holding it IS the entitlement, with no dashboard enrollment behind it.
      //
      // A pln_ id, not the prc_ price that sells it. Memberstack issues both for the same
      // product and they are not interchangeable: planConnections carry pln_, so a prc_
      // here would match nothing and hide the challenge from everyone — the same symptom as
      // the placeholder this replaced, but with nothing left to signal it was unfinished.
      key: 'challenge',
      planId: 'pln_tapping-challenge-ozb50yie',
      panelId: 'portal-challenge',
      tabField: 'tab-challenge',
      has: false
    },
    {
      // SYS Society, the audio membership. The first plan here with no panel of its own:
      // it unlocks content elsewhere on the page rather than a tab, and is tracked so promo
      // gating can tell a member who already bought it from one who hasn't.
      //
      // panelId/tabField are null rather than omitted, and the two places that assume a
      // panel skip entries without one — so a member holding only this plan still sees the
      // upsell, and a cohort member who buys it doesn't get a tab header pointing at a
      // panel that isn't on the page.
      //
      // `key` must match the server's PlanKey exactly: promos compare hide_if_has against
      // it, and a mismatch would silently never match, showing the offer to everyone.
      key: 'membership',
      planId: 'pln_sys-society-6h2m809m5',
      // The free "membership included" plan a coaching client holds while they're coached
      // counts as the membership too (lib/library-access.ts, planIdsFor on the server).
      altPlanIds: ['pln_membership-included-34f09b7'],
      panelId: null,
      tabField: null,
      has: false
    }
  ];

  // True once gateAndLoad has deferred the reveal to the server's answer. Declared here,
  // beside PLANS, because showError reads it: `var` hoists but its assignment does not, so
  // declaring it lower down left it undefined for any error thrown before gateAndLoad ran —
  // which would skip the reveal entirely and leave a blank page behind the error.
  var pendingReveal = false;

  /** Plans with a panel of their own — the ones tabs and the upsell gate care about. */
  function panelPlans() {
    var out = [];
    for (var i = 0; i < PLANS.length; i++) {
      if (PLANS[i].panelId) out.push(PLANS[i]);
    }
    return out;
  }

  function planByKey(key) {
    for (var i = 0; i < PLANS.length; i++) {
      if (PLANS[i].key === key) return PLANS[i];
    }
    return null;
  }

  function hasPlan(key) {
    var p = planByKey(key);
    return !!(p && p.has);
  }

  function heldPlans() {
    var out = [];
    for (var i = 0; i < PLANS.length; i++) {
      if (PLANS[i].has) out.push(PLANS[i]);
    }
    return out;
  }

  function byField(name) {
    return document.querySelector('[data-field="' + name + '"]');
  }

  // Find a gate container by id OR by data-field, accepting either.
  //
  // These were getElementById only, which quietly assumed Webflow ids. Everything else in
  // this file is addressed by data-field, so it is entirely reasonable to build the panels
  // that way too — and doing so used to mean the script found nothing, revealed nothing,
  // and (once the blocks were marked is-hidden) left a paying member staring at a blank
  // page with no error anywhere.
  //
  // Ids are still checked first, so pages already built that way are untouched.
  function byId(id) {
    if (!id) return null;
    return (
      document.getElementById(id) ||
      document.querySelector('[data-field="' + id + '"]') ||
      document.querySelector('[data-panel="' + id + '"]')
    );
  }

  // Every match, not just the first — Webflow duplicates elements for its mobile layout, so
  // a desktop and mobile copy of the same panel both need showing. byId returns one node;
  // this is what the gate actually iterates.
  function eachById(id, fn) {
    if (!id) return;
    var seen = [];
    var el = document.getElementById(id);
    if (el) seen.push(el);
    var sels = ['[data-field="' + id + '"]', '[data-panel="' + id + '"]'];
    for (var s = 0; s < sels.length; s++) {
      var nodes = document.querySelectorAll(sels[s]);
      for (var i = 0; i < nodes.length; i++) {
        if (seen.indexOf(nodes[i]) === -1) seen.push(nodes[i]);
      }
    }
    for (var j = 0; j < seen.length; j++) fn(seen[j]);
  }

  // The class Webflow uses to hide a block before this script runs. Putting it on every
  // gated element is what removes the flash: the page paints with them already hidden, and
  // this script's job becomes revealing the right ones rather than un-showing the wrong
  // ones half a second later.
  //
  // It must be cleared as a CLASS. show() used to only clear the inline style, which does
  // nothing against a stylesheet rule — an element carrying is-hidden would have stayed
  // hidden forever, which is the trap waiting for anyone who adds the class expecting the
  // script to undo it.
  // Both spellings, deliberately. The build uses `ishidden`; earlier notes said `is-hidden`.
  // Removing only one leaves the other on the element, and since either can carry the
  // display:none rule the block stays invisible while the DOM looks like it was revealed —
  // style="" and no matching class, which is exactly what makes this hard to spot.
  //
  // Accepting both costs one array iteration and means the page and the script cannot
  // disagree about a hyphen.
  var HIDDEN_CLASSES = ['is-hidden', 'ishidden', 'isHidden'];
  var HIDDEN_CLASS = HIDDEN_CLASSES[0];

  function show(el) {
    if (!el) return;
    el.style.display = '';
    // classList is guarded rather than assumed: this file targets old mobile browsers, and
    // a missing classList would otherwise throw and abort the whole render pass.
    if (!el.classList) return;
    for (var h = 0; h < HIDDEN_CLASSES.length; h++) el.classList.remove(HIDDEN_CLASSES[h]);
  }

  function hide(el) {
    if (!el) return;
    // Both, deliberately. The class alone would lose to any Webflow rule with higher
    // specificity; the inline style alone would be undone by a later show() but leave the
    // class behind. Setting both means hide() and show() are exact inverses.
    el.style.display = 'none';
    if (el.classList) el.classList.add(HIDDEN_CLASS);
  }

  function eachEl(selector, fn) {
    var nodes = document.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i++) fn(nodes[i]);
  }

  function setField(root, name, value) {
    var el =
      root.querySelector('[data-field="' + name + '"]') ||
      root.querySelector('.' + name) ||
      root.querySelector('#' + name);
    if (el) el.textContent = value == null ? '' : String(value);
  }

  // Multi-match on purpose. Webflow duplicates elements for its mobile layout, so a
  // querySelector here set the href on the desktop copy only and the mobile Zoom/Telegram
  // links stayed dead. Same reasoning as eachEl above. Both callers pass `document`;
  // a root-scoped caller would still behave correctly, just with one match.
  function setLink(root, name, url) {
    if (!url) return;
    var nodes = root.querySelectorAll('[data-field="' + name + '"]');
    for (var i = 0; i < nodes.length; i++) nodes[i].setAttribute('href', url);
  }

  function formatDate(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  }

  /**
   * Short date ("June 3") for recording/file cards, where the year is noise — these are
   * recent items and the card has little room. Session dates keep the long form.
   */
  function formatDateShort(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
  }

  /**
   * Iconoir (https://iconoir.com) glyphs, inlined so the portal carries no CDN or font
   * dependency — a blocked stylesheet would otherwise silently strip every icon.
   * Keyed by media_type, which the DB constrains to exactly these three values, so an
   * unknown type simply renders no icon rather than a broken one.
   *
   * Strokes are hardcoded white for the portal's dark card background. They were
   * `currentColor`, but nothing set `color` on the wrapper so the icons rendered
   * invisible. To recolour, change the hex here — a CSS `color` rule will NOT affect
   * these, which is the tradeoff for them working without any Webflow styling at all.
   */
  var MEDIA_ICONS = {
    audio:
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>' +
      '<path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v4"/><path d="M8 23h8"/></svg>',
    video:
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M2 8a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8z"/>' +
      '<path d="M15 11l6.4-3.2a.5.5 0 0 1 .7.4v7.6a.5.5 0 0 1-.7.4L15 13v-2z"/></svg>',
    pdf:
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M4 3a1 1 0 0 1 1-1h9l6 6v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3z"/>' +
      '<path d="M14 2v6h6"/></svg>'
  };

  /**
   * Paint the media icon for a card. Also stamps data-media-type on the element so
   * Webflow can style per type (size, colour, spacing) without this script knowing how.
   */
  function setIcon(root, name, mediaType) {
    var el = root.querySelector('[data-field="' + name + '"]');
    if (!el) return;
    var svg = MEDIA_ICONS[mediaType];
    el.setAttribute('data-media-type', mediaType || '');
    el.innerHTML = svg || '';
  }

  function hideAll() {
    [
      'ind-goal',
      'ind-sessions-list',
      'ind-sessions-empty',
      'ind-recordings-list',
      'ind-recordings-empty',
      'ind-files-list',
      'ind-files-empty',
      'cohort-my-goal',
      'cohort-sessions-list',
      'cohort-sessions-empty',
      'cohort-files-list',
      'cohort-files-empty',
      'cohort-my-files-list',
      'cohort-my-files-empty',
      // Custom audios: the whole section stays hidden unless this member has one.
      'custom-audios-section',
      'custom-audios-list'
    ].forEach(function (name) {
      hide(byField(name));
    });
    eachEl('[data-field="ind-sessions-completed"]', hide);
    eachEl('[data-field="ind-sessions-total"]', hide);
    eachEl('[data-field="ind-next-session-display"]', hide);
    eachEl('[data-field="ind-next-session-schedule"]', hide);
    eachEl('[data-field="cohort-session-display"]', hide);
    eachEl('[data-field="cohort-sessions-completed"]', hide);
    eachEl('[data-field="cohort-sessions-total"]', hide);
    // Challenge day blocks are hidden up front too: they are authored in Webflow and would
    // otherwise all be visible for the moment before the API answers — briefly showing
    // day 21 to someone on day 2.
    eachEl('[data-challenge-day]', hide);
    eachEl('[data-challenge-state]', hide);
    // Hidden up front like the rest, even though it shows for the OPPOSITE audience: a
    // member who holds the challenge would otherwise see "join the challenge" flash before
    // the API says they already have.
    eachEl('[data-field="challenge-join"]', hide);
    eachEl('[data-field="challenge-telegram-link"]', hide);
    eachEl('[data-field="challenge-name"]', hide);
    eachEl('[data-field="challenge-current-day"]', hide);
    eachEl('[data-field="challenge-total-days"]', hide);
    eachEl('[data-field="challenge-starts-at"]', hide);
    eachEl('[data-field="challenge-closes-at"]', hide);
    eachEl('[data-field="challenge-days-remaining"]', hide);
    // Promos and their page wrappers, for the same reason as the challenge days above.
    // These were the one gated thing hideAll never covered, which was survivable only while
    // Webflow was left to hide them: a page that did NOT mark them hidden painted every
    // offer for the moment before the API answered, including offers for things the member
    // had already bought. Hiding here makes the script's default match the documented one
    // instead of depending on how each page happened to be built.
    eachEl('[data-promo]', hide);
    eachEl('[data-promo-page]', hide);
  }

  function showError(message) {
    // A failed load must still resolve the page: gateAndLoad now defers every reveal to the
    // server's answer, so without this a fetch failure would leave panels and upsell alike
    // hidden forever — a blank page rather than an error with context around it.
    if (pendingReveal) revealFromPlans();
    var errorEl = byField('portal-error');
    if (errorEl) {
      var msgEl = errorEl.querySelector('[data-field="message"]');
      if (msgEl && message) msgEl.textContent = message;
      show(errorEl);
    } else {
      console.error('[portal] ' + (message || 'Unable to load portal data.'));
    }
  }

  // ===== Media player =====
  //
  // A bottom sheet containing an IFRAME pointed at dashboard.showyourspark.com/player.
  //
  // Why a frame: members fall asleep to these recordings, so playback has to survive a
  // screen lock, which needs a media session, which only reaches the OS notification when it
  // comes from the same frame as the media element. That could never work from this script.
  //
  // Why a sheet and not the dialog this replaced: the dialog's close button did not close.
  // It minimised the player into a bar, which is useful behaviour attached to the wrong
  // word. There is now ONE surface with ONE X, and the X stops the audio and takes the
  // sheet away. Locking the phone with the sheet open keeps playing, which is the case that
  // actually matters.
  //
  // The frame owns the transport and its own chrome. This file owns where the sheet sits.

  var APP_URL = 'https://dashboard.showyourspark.com';

  // The one frame, created once and NEVER re-parented. Moving an iframe in the DOM reloads
  // it, which destroys the media element and stops playback — exactly the failure this
  // whole design exists to prevent. The dim backdrop below is therefore a SIBLING of the
  // host, never a parent: an ancestor toggling display would be just as fatal.
  var playerFrame = null;
  var playerReady = false;
  var queuedPlay = null;
  var nowPlaying = null;

  function ensurePlayerFrame() {
    if (playerFrame) return playerFrame;

    // The dim goes in first so it sits BEHIND the sheet in paint order without either of
    // them needing a z-index war. Clicking it closes, same as the X.
    var dim = document.createElement('div');
    dim.setAttribute('data-field', 'player-dim');
    dim.className = 'sys-player-dim';
    dim.addEventListener('click', closeSheet);
    document.body.appendChild(dim);

    var host = document.createElement('div');
    host.setAttribute('data-field', 'player-frame-host');
    host.className = 'sys-player-host is-closed';
    document.body.appendChild(host);

    var frame = document.createElement('iframe');
    frame.src = APP_URL + '/player';
    frame.title = 'Player';
    // fullscreen for video; autoplay so playback survives the frame being handed a
    // different track. No microphone — unlike the search widget, nothing in here listens.
    frame.allow = 'fullscreen; autoplay';
    frame.setAttribute('scrolling', 'no');
    frame.style.cssText = 'width:100%;border:0;display:block;min-height:120px;';
    host.appendChild(frame);

    playerFrame = frame;
    return frame;
  }

  // Tell the frame what to play. The first card click normally beats the frame's own load,
  // so a message sent before it is listening is kept and flushed on player-ready. (The
  // previous design had a second, unqueued channel for its minimise/expand messages, and
  // the very first one was silently dropped every time. One queued channel now.)
  function playInFrame(id, title, url, fileType, downloadUrl) {
    var frame = ensurePlayerFrame();
    var message = {
      type: 'play-item',
      id: id,
      src: url,
      title: title || '',
      mediaType: fileType === 'video' ? 'video' : 'audio',
      downloadUrl: downloadUrl || null
    };
    nowPlaying = { id: id, title: title || '' };
    if (!playerReady) {
      queuedPlay = message;
      return;
    }
    frame.contentWindow.postMessage(message, APP_URL);
  }

  function openSheet(id, title, url, fileType) {
    ensurePlayerFrame();
    // The url is both what plays and what downloads: a presigned R2 link the member is
    // already entitled to. The frame renders the download control next to the title.
    playInFrame(id, title, url, fileType, url);
    setPlayerPlacement('open');
  }

  // Close means close: the sheet goes and the audio stops. Reached from the frame's X, from
  // a click on the dim, and from Escape.
  function closeSheet() {
    nowPlaying = null;
    queuedPlay = null;
    if (playerFrame && playerReady) {
      playerFrame.contentWindow.postMessage({ type: 'stop' }, APP_URL);
    }
    setPlayerPlacement('closed');
  }

  // Where the sheet sits. Class for appearance, geometry in JS — see below.
  function setPlayerPlacement(mode) {
    var host = byField('player-frame-host');
    if (!host) return;
    host.className = 'sys-player-host ' + (mode === 'open' ? 'is-open' : 'is-closed');
    var dim = byField('player-dim');
    if (dim) dim.className = 'sys-player-dim ' + (mode === 'open' ? 'is-open' : '');
    // The page behind must not scroll under an open sheet. Restored to '' rather than to a
    // saved value, matching what the old modal did — nothing else on this page sets it.
    document.body.style.overflow = mode === 'open' ? 'hidden' : '';
    applyPlacementGeometry(host, mode);
    // Logged AFTER the geometry is applied, not before. Measuring first reported the
    // PREVIOUS state — a 300x150 box at top:1012 on a 1241x794 viewport, which read as a
    // broken sheet when the sheet was in fact correct. A diagnostic that lies is worse than
    // none, because it sends the next person hunting a bug that is not there.
    if (window.SYS_PLAYER_DEBUG) {
      var r = host.getBoundingClientRect();
      console.log('[player] placement=' + mode,
        'host=' + Math.round(r.width) + 'x' + Math.round(r.height),
        'top=' + Math.round(r.top),
        'frameH=' + (playerFrame ? playerFrame.style.height || '(unset)' : '(no frame)'),
        'viewport=' + window.innerWidth + 'x' + window.innerHeight);
      // Which ancestor is trapping position:fixed? A transform, filter, perspective or
      // contain on ANY ancestor makes fixed resolve against that element instead of the
      // viewport, which is how a sheet meant for the bottom of the screen ends up mid-page.
      var node = host.parentNode, trap = null;
      while (node && node.nodeType === 1 && !trap) {
        var cs = window.getComputedStyle(node);
        if ((cs.transform && cs.transform !== 'none') ||
            (cs.filter && cs.filter !== 'none') ||
            (cs.perspective && cs.perspective !== 'none') ||
            (cs.contain && cs.contain !== 'none') ||
            cs.willChange === 'transform') {
          trap = (node.tagName || '?') + (node.className ? '.' + String(node.className).split(' ')[0] : '') +
            ' {transform:' + cs.transform + '; filter:' + cs.filter + '; contain:' + cs.contain + '}';
        }
        node = node.parentNode;
      }
      console.log('[player] fixed-trap:', trap || 'none found');
    }
  }

  // Position the sheet in JS against the real viewport, rather than trusting position:fixed
  // to mean "relative to the screen".
  //
  // It does not always. A transform, filter, perspective or contain on ANY ancestor makes a
  // fixed child resolve against THAT element instead of the viewport, and Webflow applies
  // transforms freely for page transitions and sticky navs. The measured proof, from the
  // live page: an element styled left:0;right:0;bottom:0 reported back as 560px wide at
  // 333px from the top — a box mid-page, not the screen's bottom edge. So it was being
  // drawn behind the dialog, which is why it looked like nothing had happened.
  //
  // Writing the numbers directly cannot be overridden by an ancestor's stacking context.
  // It costs a repositioning on resize, which watchViewport handles.
  function applyPlacementGeometry(host, mode) {
    var st = host.style;
    st.left = '0px';
    st.right = 'auto';
    st.top = 'auto';
    st.bottom = '0px';
    st.width = window.innerWidth + 'px';
    st.maxWidth = 'none';
    // Closed is hidden but still LAID OUT at full width, so the frame keeps measuring itself
    // at the width it will be shown at. Parking it at 1px once made the frame measure a tall
    // thin column and report a nonsense height. visibility, not display:none, which would
    // stop the frame rendering at all.
    if (mode !== 'open') return;

    var dim = byField('player-dim');
    if (dim) {
      dim.style.left = '0px';
      dim.style.top = '0px';
      dim.style.width = window.innerWidth + 'px';
      dim.style.height = window.innerHeight + 'px';
    }
  }

  // Keep the geometry honest through rotation and browser-chrome changes. Cheap: it only
  // rewrites a few style properties, and only while the player exists.
  function watchViewport() {
    window.addEventListener('resize', function () {
      var host = byField('player-frame-host');
      if (!host) return;
      applyPlacementGeometry(host, host.className.indexOf('is-open') !== -1 ? 'open' : 'closed');
    });
  }

  function initModal() {
    // Escape closes, but only when something is open. The old handler ran unconditionally
    // and cleared body.style.overflow on any Escape press anywhere on the page.
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      var host = byField('player-frame-host');
      if (host && host.className.indexOf('is-open') !== -1) closeSheet();
    });

    // The frame talking back: it is listening, it changed size, it was closed, or playback
    // started or stopped.
    window.addEventListener('message', function (e) {
      if (!playerFrame || e.source !== playerFrame.contentWindow) return;
      var data = e.data;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'player-ready') {
        playerReady = true;
        if (queuedPlay) {
          playerFrame.contentWindow.postMessage(queuedPlay, APP_URL);
          queuedPlay = null;
        }
      } else if (data.type === 'resize' && typeof data.height === 'number') {
        playerFrame.style.height = data.height + 'px';
      } else if (data.type === 'close') {
        // Member pressed the X inside the frame. It has already stopped itself; this side
        // just takes the sheet away.
        nowPlaying = null;
        setPlayerPlacement('closed');
      } else if (data.type === 'player-state') {
        // Stay in step with what the frame believes it is playing, which can change without
        // this script asking — a lock-screen tap, say.
        if (data.title) nowPlaying = { id: data.id, title: data.title };
      }
    });
  }

  // The sheet is positioned by this stylesheet plus applyPlacementGeometry, not by Webflow,
  // because "never re-parent the frame" is a code invariant and must not depend on a class
  // someone could rename in the designer. Nothing here needs building in Webflow.
  function injectPlayerStyles() {
    if (document.getElementById('sys-player-styles')) return;
    var css =
      '.sys-player-host{position:fixed;z-index:2147483000;' +
      'background:#fff2df;border-radius:16px 16px 0 0;' +
      'box-shadow:0 -4px 24px rgba(0,0,0,0.28);' +
      'transition:transform .22s ease, visibility .22s;}' +
      // Laid out at full width but hidden and pushed off the bottom edge, so the frame keeps
      // measuring itself honestly while out of sight.
      '.sys-player-host.is-closed{visibility:hidden;pointer-events:none;transform:translateY(100%);}' +
      '.sys-player-host.is-open{visibility:visible;pointer-events:auto;transform:none;}' +
      '.sys-player-host.is-open iframe{min-height:120px;}' +
      // The dim sits below the sheet's z-index and above the page.
      '.sys-player-dim{position:fixed;z-index:2147482999;background:rgba(14,14,13,0.55);' +
      'visibility:hidden;opacity:0;transition:opacity .22s ease, visibility .22s;}' +
      '.sys-player-dim.is-open{visibility:visible;opacity:1;}';
    var style = document.createElement('style');
    style.id = 'sys-player-styles';
    style.appendChild(document.createTextNode(css));
    document.head.appendChild(style);
  }
  // ===== Tab header (new) =====

  function initTabs() {
    var tabsHeader = byField('plan-tabs-header');

    // Only plans with a panel can be tabbed to. Counting the audio membership here would
    // give a cohort member who buys it a two-tab header whose second tab points at nothing.
    //
    // panelOnPage for the same reason: the panel has to be on THIS page, not merely named in
    // the registry. The challenge has its own page, so without this a member holding the
    // challenge and a coaching plan got a two-tab header on the coaching page whose
    // challenge tab pointed at a panel that isn't in this document — the identical
    // "points at nothing" failure the line above already guards against for the membership.
    var held = heldPlans().filter(function (p) {
      return !!p.panelId && panelOnPage(p.panelId);
    });

    // Show tabs whenever the member holds MORE THAN ONE panel — previously this required
    // holding BOTH of exactly two, so a member with any other combination would have got no
    // tab header at all and no way to reach their second panel.
    if (held.length < 2) {
      hide(tabsHeader);
      return;
    }

    // Not shown while the reveal is still pending. init() runs this before the fetch
    // returns, so `held` here is the browser's guess — and revealing the header plus the
    // first panel on a guess is a flash when the server disagrees, which is exactly what
    // it looked like: the tabs and the individual panel opened and then shut again.
    //
    // revealFromPlans calls initTabs again once the server has answered, so nothing is lost
    // by staying shut now; the handlers below are still bound either way.
    if (!pendingReveal) show(tabsHeader);

    function activate(key) {
      // Only switch to a panel the member actually holds.
      if (!hasPlan(key)) return;

      // Hide every panel, then show the one asked for. The old version was an if/else over
      // two panels, whose else-branch meant any unrecognised key showed the cohort panel.
      for (var i = 0; i < PLANS.length; i++) {
        var p = PLANS[i];
        eachById(p.panelId, p.key === key ? show : hide);
        var tab = byField(p.tabField);
        if (tab) tab.classList.toggle('is-active', p.key === key);
      }
    }

    for (var i = 0; i < held.length; i++) {
      (function (p) {
        var tab = byField(p.tabField);
        if (tab) {
          tab.addEventListener('click', function () { activate(p.key); });
        }
      })(held[i]);
    }

    // Default to the first plan the member actually holds, in registry order. Was hardcoded
    // to 'individual', which the guard then rejected for a cohort-only member — leaving no
    // tab visually active.
    // Same reason as the header above: opening the first panel now would be acting on the
    // guess. Once the server answers, revealFromPlans opens the held panels and calls this
    // again, and this line then picks the tab to start on.
    if (!pendingReveal) activate(held[0].key);
  }

  // ===== Individual coaching render (unchanged) =====

  function renderNextSession(value) {
    if (!value || isNaN(new Date(value).getTime())) {
      eachEl('[data-field="ind-next-session-display"]', hide);
      eachEl('[data-field="ind-next-session-schedule"]', show);
      return;
    }

    var d = new Date(value);

    eachEl('[data-field="ind-next-session-date"]', function (el) {
      el.textContent = d.toLocaleDateString(undefined, {
        month: 'long',
        day: 'numeric'
      });
    });

    eachEl('[data-field="ind-next-session-time"]', function (el) {
      el.textContent = d.toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short'
      });
    });

    eachEl('[data-field="ind-next-session-display"]', show);
    eachEl('[data-field="ind-next-session-schedule"]', hide);
  }

  function renderClient(client) {
    client = client || {};

    var goalEl = byField('ind-goal');
    if (goalEl) {
      goalEl.textContent = client.goal || '';
      show(goalEl);
    }

    var doneText =
      client.sessions_done == null ? '0' : String(client.sessions_done);
    eachEl('[data-field="ind-sessions-completed"]', function (el) {
      el.textContent = doneText;
      show(el);
    });

    var totalText =
      client.total_sessions == null ? '0' : String(client.total_sessions);
    eachEl('[data-field="ind-sessions-total"]', function (el) {
      el.textContent = totalText;
      show(el);
    });

    // Point the schedule CTA at this client's booking link (their own, else the global
    // one — the API applies that precedence). setLink no-ops on a falsy url, so when the
    // API sends null the button keeps whatever href Webflow authored on it.
    setLink(document, 'ind-next-session-schedule', client.calendar_url);
    setLink(document, 'ind-schedule-link', client.calendar_url);

    renderNextSession(client.next_session_at);
  }

  function renderList(listEl, emptyEl, items, fill) {
    items = items || [];

    if (!listEl) return;

    var template = listEl.firstElementChild;
    if (!template) {
      hide(listEl);
      show(emptyEl);
      return;
    }

    template.style.display = 'none';

    if (!items.length) {
      hide(listEl);
      show(emptyEl);
      return;
    }

    while (listEl.children.length > 1) {
      listEl.removeChild(listEl.lastChild);
    }

    var fragment = document.createDocumentFragment();
    items.forEach(function (item, index) {
      var card = template.cloneNode(true);
      card.removeAttribute('id');
      // show(), not a bare style reset: the clone inherits every class from the template,
      // so a template carrying is-hidden would produce a list of invisible cards. This is
      // the one place a hidden class propagates by copying rather than by being set.
      show(card);
      // The index reaches the fillers so a playable card can identify itself to the player
      // frame. The payload carries no id of its own, and the signed url is NOT usable as one
      // — it is re-minted on every fetch, so keying on it would remount the player and kill
      // the audio the next time this list re-rendered.
      fill(card, item, index);
      fragment.appendChild(card);
    });
    listEl.appendChild(fragment);

    hide(emptyEl);
    show(listEl);
  }

  /**
   * Client actions as separate rows with a light rule between them, not one run-on line.
   * Built here with inline styles so it works on the existing Webflow element unchanged;
   * `.portal-action-item` lets Webflow restyle the rows later. textContent per item, so
   * nothing typed in the dashboard is ever parsed as HTML. Falls back to the plain text
   * when the API predates `next_action_items`.
   */
  function fillActionItems(root, name, items, fallbackText) {
    var el =
      root.querySelector('[data-field="' + name + '"]') ||
      root.querySelector('.' + name) ||
      root.querySelector('#' + name);
    if (!el) return;
    if (!items || !items.length) {
      el.textContent = fallbackText == null ? '' : String(fallbackText);
      return;
    }
    el.textContent = '';
    for (var i = 0; i < items.length; i++) {
      var row = document.createElement('div');
      row.className = 'portal-action-item';
      row.style.padding = '8px 0';
      if (i > 0) row.style.borderTop = '1px solid rgba(0, 0, 0, 0.08)';
      row.textContent = String(items[i]);
      el.appendChild(row);
    }
  }

  function fillSessionCard(card, session) {
    setField(card, 'ind-session-number', session.session_number);
    setField(card, 'ind-session-date', formatDate(session.session_date));
    fillActionItems(card, 'ind-session-notes', session.next_action_items, session.next_actions);
  }

  function fillRecordingCard(card, recording, index) {
    setField(card, 'ind-recording-title', recording.title);
    setField(card, 'ind-recording-label', recording.session_label || '');
    setField(card, 'ind-recording-date', formatDateShort(recording.recorded_at));

    var url = recording.public_url || '';
    var fileType = recording.file_type || 'video';
    var title = recording.title || '';

    // Deliberately the RAW file_type, not the 'video'-defaulted one above: that default
    // exists only to pick modal-vs-new-tab, and using it here would stamp a video icon on
    // every item whose type is missing — a confident wrong answer instead of no answer.
    setIcon(card, 'ind-recording-icon', recording.file_type);

    card.style.cursor = 'pointer';
    card.addEventListener('click', function () {
      if (fileType === 'pdf') {
        window.open(url, '_blank', 'noopener,noreferrer');
      } else {
        openSheet('rec-' + index, title, url, fileType);
      }
    });
  }

  function fillFileCard(card, file, index) {
    setField(card, 'ind-file-title', file.title);
    setField(card, 'ind-file-description', file.description || '');
    setField(card, 'ind-file-date', formatDateShort(file.uploaded_at));

    var url = file.public_url || '';
    var fileType = file.file_type || 'audio';
    var title = file.title || '';

    // Raw file_type, not the 'audio'-defaulted one — see fillRecordingCard.
    setIcon(card, 'ind-file-icon', file.file_type);

    card.style.cursor = 'pointer';
    card.addEventListener('click', function () {
      if (fileType === 'pdf') {
        window.open(url, '_blank', 'noopener,noreferrer');
      } else {
        openSheet('file-' + index, title, url, fileType);
      }
    });
  }

  // ===== Custom audios (CC-14) =====
  //
  // Recordings Lindsay made for this one person. The payload carries an id per item (unlike
  // recordings/files), so the player key uses it — stable across re-renders even though the
  // signed stream_url is re-minted on every fetch.
  function fillCustomAudioCard(card, audio) {
    setField(card, 'custom-audio-title', audio.title);
    setField(card, 'custom-audio-description', audio.description || '');
    setField(card, 'custom-audio-date', formatDateShort(audio.delivered_at));
    setIcon(card, 'custom-audio-icon', audio.file_type);

    var url = audio.stream_url || '';
    var fileType = audio.file_type || 'audio';
    var title = audio.title || '';

    card.style.cursor = 'pointer';
    card.addEventListener('click', function () {
      openSheet('custom-' + audio.id, title, url, fileType);
    });
  }

  // A page with no custom-audio section of its own shows them at the top of My Files instead.
  //
  // The section is optional Webflow markup, and without it a delivered audio had nowhere to
  // appear: the dashboard said "delivered" and the member saw nothing. My Files is the list
  // members already look in for things Lindsay has sent them, so that is the fallback. Once
  // the page has a `custom-audios-list`, this returns the files untouched.
  function filesWithCustomAudios(data) {
    var files = data.files || [];
    var audios = data.custom_audios || [];
    if (!audios.length || byField('custom-audios-list')) return files;
    var asFiles = [];
    for (var i = 0; i < audios.length; i++) {
      asFiles.push({
        title: audios[i].title,
        description: audios[i].description,
        uploaded_at: audios[i].delivered_at,
        public_url: audios[i].stream_url,
        file_type: audios[i].file_type
      });
    }
    return asFiles.concat(files);
  }

  // No empty state on purpose: most members will never have one, so an empty section would
  // only advertise something they can't get here. With none, the section stays hidden.
  function renderCustomAudios(audios) {
    var section = byField('custom-audios-section');
    audios = audios || [];
    if (!audios.length) {
      hide(section);
      return;
    }
    renderList(byField('custom-audios-list'), null, audios, fillCustomAudioCard);
    show(section);
  }

  // ===== Cohort render (new) =====

  // A session is locked until its own date passes, UNLESS the cohort's
  // end date has passed, in which case everything unlocks regardless.
  //
  // The API is now authoritative: it sends `locked` per session and withholds the recording
  // URL and file list for locked ones, so a locked session cannot be played even by reading
  // the response directly. This function remains for presentation — deciding which DOM row
  // to show — and as a fallback for a cached script talking to an older payload.
  //
  // Fails closed: a missing or unparseable session_date leaves the session locked.
  function isCohortSessionLocked(session, cohort) {
    if (typeof session.locked === 'boolean') return session.locked;

    var today = new Date();

    var cohortEnd = cohort && cohort.end_date ? new Date(cohort.end_date) : null;
    if (cohortEnd && !isNaN(cohortEnd.getTime()) && today >= cohortEnd) {
      return false;
    }

    var unlockDate = session.session_date ? new Date(session.session_date) : null;
    if (!unlockDate || isNaN(unlockDate.getTime())) return true;

    return today < unlockDate;
  }

  function fillCohortSessionCard(card, session, cohort) {
    setField(card, 'cohort-session-number', 'Session ' + session.session_number);
    setField(card, 'cohort-session-title', session.title || '');
    setField(card, 'cohort-session-prompt', session.prompt_text || '');

    var lockedRow = card.querySelector('[data-field="cohort-session-locked"]');
    var unlockedRow = card.querySelector('[data-field="cohort-session-unlocked"]');
    var locked = isCohortSessionLocked(session, cohort);

    if (locked) {
      show(lockedRow);
      hide(unlockedRow);
      card.style.cursor = '';
    } else {
      hide(lockedRow);
      show(unlockedRow);
      setField(card, 'cohort-session-date', formatDate(session.session_date));

      var url = session.recording_url || '';
      var fileType = session.file_type || 'video';
      var title = session.title || ('Session ' + session.session_number);

      if (url) {
        card.style.cursor = 'pointer';
        card.addEventListener('click', function () {
          if (fileType === 'pdf') {
            window.open(url, '_blank', 'noopener,noreferrer');
          } else {
            openSheet('cohort-s' + session.session_number, title, url, fileType);
          }
        });
      }
    }
  }

  function fillCohortFileCard(card, file, index) {
    setField(card, 'cohort-file-title', file.title);
    setField(card, 'cohort-file-description', file.description || '');
    setField(card, 'cohort-file-date', formatDateShort(file.uploaded_at));

    var url = file.public_url || '';
    var fileType = file.file_type || 'audio';
    var title = file.title || '';

    // Raw file_type, not the 'audio'-defaulted one — see fillRecordingCard.
    setIcon(card, 'cohort-file-icon', file.file_type);

    card.style.cursor = 'pointer';
    card.addEventListener('click', function () {
      if (fileType === 'pdf') {
        window.open(url, '_blank', 'noopener,noreferrer');
      } else {
        openSheet('cohort-file-' + index, title, url, fileType);
      }
    });
  }

  function fillCohortMyFileCard(card, file, index) {
    setField(card, 'cohort-my-file-title', file.title);
    setField(card, 'cohort-my-file-description', file.description || '');
    setField(card, 'cohort-my-file-date', formatDateShort(file.uploaded_at));

    var url = file.public_url || '';
    var fileType = file.file_type || 'audio';
    var title = file.title || '';

    // Raw file_type, not the 'audio'-defaulted one — see fillRecordingCard.
    setIcon(card, 'cohort-my-file-icon', file.file_type);

    card.style.cursor = 'pointer';
    card.addEventListener('click', function () {
      if (fileType === 'pdf') {
        window.open(url, '_blank', 'noopener,noreferrer');
      } else {
        openSheet('cohort-my-' + index, title, url, fileType);
      }
    });
  }

  // The cohort's next session is derived, not a stored field: the earliest scheduled
  // session still in the future. Mirrors renderNextSession on the individual side, but
  // there's no "schedule a session" counterpart — cohort dates are fixed by the coach,
  // so when nothing is upcoming the whole block simply hides.
  function renderCohortNextSession(sessions) {
    var now = new Date();
    var next = null;

    (sessions || []).forEach(function (s) {
      if (!s.session_date) return;
      var d = new Date(s.session_date);
      if (isNaN(d.getTime()) || d < now) return;
      if (!next || d < next) next = d;
    });

    if (!next) {
      eachEl('[data-field="cohort-session-display"]', hide);
      return;
    }

    eachEl('[data-field="cohort-next-session-date"]', function (el) {
      el.textContent = next.toLocaleDateString(undefined, {
        month: 'long',
        day: 'numeric'
      });
    });

    eachEl('[data-field="cohort-next-session-time"]', function (el) {
      el.textContent = next.toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short'
      });
    });

    eachEl('[data-field="cohort-session-display"]', show);
  }

  function renderCohort(cohort) {
    if (!cohort) return;
    cohort = cohort || {};

    var goalEl = byField('cohort-my-goal');
    if (goalEl) {
      goalEl.textContent = cohort.member_goal || '';
      show(goalEl);
    }

    var cohortDone =
      cohort.sessions_done == null ? '0' : String(cohort.sessions_done);
    eachEl('[data-field="cohort-sessions-completed"]', function (el) {
      el.textContent = cohortDone;
      show(el);
    });

    var cohortTotal =
      cohort.total_sessions == null ? '0' : String(cohort.total_sessions);
    eachEl('[data-field="cohort-sessions-total"]', function (el) {
      el.textContent = cohortTotal;
      show(el);
    });

    renderCohortNextSession(cohort.sessions);

    setLink(document, 'cohort-zoom-link', cohort.zoom_link);
    setLink(document, 'cohort-telegram-link', cohort.telegram_link);

    renderList(
      byField('cohort-sessions-list'),
      byField('cohort-sessions-empty'),
      cohort.sessions,
      function (card, session) {
        fillCohortSessionCard(card, session, cohort);
      }
    );

    renderList(
      byField('cohort-files-list'),
      byField('cohort-files-empty'),
      cohort.files,
      fillCohortFileCard
    );

    renderList(
      byField('cohort-my-files-list'),
      byField('cohort-my-files-empty'),
      cohort.my_files,
      fillCohortMyFileCard
    );
  }

  function render(data) {
    data = data || {};

    applyServerPlans(data.plans);
    revealFromPlans();

    if (data.client) renderClient(data.client);

    renderList(
      byField('ind-sessions-list'),
      byField('ind-sessions-empty'),
      data.sessions,
      fillSessionCard
    );
    renderList(
      byField('ind-recordings-list'),
      byField('ind-recordings-empty'),
      data.recordings,
      fillRecordingCard
    );
    renderList(
      byField('ind-files-list'),
      byField('ind-files-empty'),
      filesWithCustomAudios(data),
      fillFileCard
    );
    renderCustomAudios(data.custom_audios);

    if (data.cohort) renderCohort(data.cohort);

    renderChallenge(data.challenge, data.challenge_joining_open);
    renderPromos(data.promo_codes);
  }

  /**
   * Re-apply the gate using the plans the SERVER decided on.
   *
   * gateAndLoad runs first, from $memberstackDom, because panels have to be resolved before
   * the fetch returns — otherwise the page sits blank while the request is in flight. That
   * is fine when both halves read the same account, which is every real case.
   *
   * It is not fine when the two disagree. PORTAL_PRETEND_PLANS makes the server believe
   * something different for one member, and it cannot reach the browser: the chrome opened
   * tabs and panels for plans the payload was empty for, and hid the upsell that the empty
   * payload was there to serve. Whatever the server says is authoritative, so once it has
   * spoken, the gate is applied again from its answer.
   *
   * Absent `plans` (an older server), this no-ops and the original behaviour stands.
   */
  function applyServerPlans(plans) {
    if (!plans) return;

    for (var i = 0; i < PLANS.length; i++) {
      PLANS[i].has = plans[PLANS[i].key] === true;
    }
  }

  // ===== 21-day challenge =====

  // Like promos, the content is authored entirely in Webflow: Lindsay builds all 21 day
  // blocks on the page, each marked data-challenge-day="4". This script only reveals the
  // days the API says are unlocked, and hides the rest.
  //
  // The server decides. It sends `unlocked_days` and nothing else about the schedule, so a
  // locked day's content is never in the response to begin with — the same lesson the
  // cohort session lock had to learn, where hiding a row client-side still shipped the
  // recording URL to anyone reading the network tab.
  //
  // The sentence a state block says, written straight into the element.
  //
  // This is the one place the script authors member-facing copy rather than revealing what
  // Webflow already holds. It earns the exception because both sentences are a fixed phrase
  // wrapped around a server value — a date, a countdown — and threading those through
  // separate data-field spans meant Lindsay hand-building a span inside every heading and
  // keeping the wording either side of it in sync. Hardcoding the whole line is the trade
  // she asked for: the text lives here, and Webflow holds only the styling.
  //
  // Returning '' means "say nothing" — the block still shows, carrying whatever Webflow
  // authored. That is what keeps 'finished' and 'none' working as ordinary content blocks.
  function stateText(state, challenge) {
    if (state === 'not_started') {
      var starts = formatDate(challenge.starts_at);
      // No date yet (a run created before its dates are settled) has no sentence to make.
      // Falls back to Webflow's own copy rather than "begins on " trailing into nothing.
      return starts ? 'The next challenge begins on ' + starts : '';
    }
    if (state === 'running') {
      var left = challenge.days_remaining;
      if (left == null) return '';
      // Singular on the last day. "available for 1 more days" is the kind of thing that
      // reads as broken to the person it matters most to.
      if (left <= 0) return 'This challenge closes today';
      if (left === 1) return 'This challenge will be available for 1 more day';
      return 'This challenge will be available for ' + left + ' more days';
    }
    // 'finished' and 'none' are pure Webflow content — an upsell and a waitlist button —
    // so the script has nothing to add and must not clear what she wrote.
    return '';
  }

  // Write a state's sentence, but ONLY into a leaf element.
  //
  // The guard is the whole point. data-challenge-state does double duty: on a bare heading
  // it labels a sentence, but on a wrapper it marks the region holding the day blocks and
  // the Telegram link (see the build list). Writing textContent into that wrapper would
  // delete all of it. So anything with a child element is treated as a container and left
  // untouched, which lets both usages share one attribute safely.
  function writeStateText(el, state, challenge) {
    if (el.children && el.children.length > 0) return;
    var text = stateText(state, challenge);
    if (text) el.textContent = text;
  }

  // eachEl throughout, never byField: Webflow duplicates elements for mobile.
  function renderChallenge(challenge, joiningOpen) {
    // The join CTA is the one element on this page with INVERTED logic: it is for people who
    // do NOT have the challenge, so it shows exactly when everything else here is hidden.
    //
    // `challenge` is non-null whenever the member holds either challenge plan — bought
    // outright, or the free twin the audio membership carries — so this covers both routes
    // without knowing which one applied.
    //
    // It also disappears once the run stops taking joiners. That is the whole point of the
    // cutoff: selling a 21-day group challenge to someone arriving with five days left is
    // what it exists to prevent, and a cutoff that leaves the button up prevents nothing.
    //
    // joiningOpen is sent separately from `challenge` because that object is only built for
    // members who already hold the plan — the audience this button is NOT for. Undefined
    // (an older server) reads as open, so the button behaves as it did before.
    var canJoin = joiningOpen !== false;
    eachEl('[data-field="challenge-join"]', !challenge && canJoin ? show : hide);

    // Not entitled — no challenge plan at all. Hide everything challenge-related.
    if (!challenge) {
      eachEl('[data-challenge-day]', hide);
      eachEl('[data-challenge-state]', hide);
      // The Telegram link too. setLink below only ever SETS an href, so a non-member kept
      // whatever Webflow authored — a visible button into the members' group, sitting right
      // next to the one asking them to join. It is the counterpart of challenge-join and
      // must be its exact opposite.
      eachEl('[data-field="challenge-telegram-link"]', hide);
      return;
    }

    var state = challenge.state || 'none';
    var unlocked = challenge.unlocked_days || [];

    // Webflow authors one block per state — data-challenge-state="finished" and so on —
    // and exactly one shows. This is what keeps a finished run from going blank: the
    // account is permanent and nothing is ever revoked, so a member who has just finished
    // 21 days lands on "that run is over, here's what's next" rather than an empty panel.
    // That moment is the best upsell in the product.
    eachEl('[data-challenge-state]', function (el) {
      if (el.getAttribute('data-challenge-state') === state) {
        writeStateText(el, el.getAttribute('data-challenge-state'), challenge);
        show(el);
      } else hide(el);
    });

    // Days only exist while the run is live. Every other state carries none, so this
    // hides them all without needing to special-case each one.
    eachEl('[data-challenge-day]', function (el) {
      var n = parseInt(el.getAttribute('data-challenge-day'), 10);
      // A non-numeric or unlisted day stays hidden. Fails closed, so a typo in the Webflow
      // attribute costs a hidden day rather than revealing day 21 on day one.
      if (!isNaN(n) && unlocked.indexOf(n) !== -1) show(el);
      else hide(el);
    });

    eachEl('[data-field="challenge-name"]', function (el) {
      el.textContent = challenge.name || '';
      show(el);
    });
    eachEl('[data-field="challenge-current-day"]', function (el) {
      el.textContent = challenge.current_day == null ? '' : String(challenge.current_day);
      show(el);
    });
    eachEl('[data-field="challenge-total-days"]', function (el) {
      el.textContent = challenge.total_days == null ? '' : String(challenge.total_days);
      show(el);
    });
    eachEl('[data-field="challenge-starts-at"]', function (el) {
      el.textContent = formatDate(challenge.starts_at);
      show(el);
    });
    eachEl('[data-field="challenge-closes-at"]', function (el) {
      el.textContent = formatDate(challenge.closes_at);
      show(el);
    });
    // "Available for X more days". The server counts this, in the run's own timezone — the
    // browser doing date math off closes_at would answer by the member's device clock and
    // disagree by a day for anyone travelling or set to the wrong zone.
    eachEl('[data-field="challenge-days-remaining"]', function (el) {
      el.textContent = challenge.days_remaining == null ? '' : String(challenge.days_remaining);
      show(el);
    });

    // Shown only now, on the entitled path, and only when there is somewhere to send them.
    // A run with no Telegram URL leaves the button hidden rather than dead.
    if (challenge.telegram_link) {
      setLink(document, 'challenge-telegram-link', challenge.telegram_link);
      eachEl('[data-field="challenge-telegram-link"]', show);
    } else {
      eachEl('[data-field="challenge-telegram-link"]', hide);
    }
  }

  // ===== Promo blocks =====

  // A promo block is authored entirely in Webflow: its image, copy, layout and hardcoded
  // button all live there, and this script never writes a word of it. Lindsay marks the
  // element data-promo="cohort-upsell" and the dashboard holds a rule for that code.
  //
  // All this does is reveal the blocks whose code the API returned, and hide the rest.
  //
  // Placement is the second half of the decision, and it is made here rather than on the
  // server because only the browser knows which page it is on. Lindsay wraps each page's
  // promo blocks in one element carrying that page's key —
  //
  //   <div data-promo-page="membership"> ... blocks ... </div>
  //
  // so the same block can be authored on every page and the dashboard decides where it
  // actually appears. A block in no wrapper is page-agnostic and behaves exactly as before,
  // which is what keeps this backwards compatible with pages built before wrappers existed.
  //
  // Hiding the rest is the load-bearing half. Anything without a matching live rule stays
  // hidden, so a mistyped attribute costs an impression — which Lindsay notices — rather
  // than showing a cohort offer to someone who already bought the cohort, which nobody
  // notices. It also means the blocks are hidden by default without Webflow having to set
  // that up, and re-running is idempotent.
  //
  // The decision is the API's, not this script's. portal.js and the server deliberately
  // disagree about plan detection (see gateAndLoad: $memberstackDom's `active` is trusted
  // only when explicitly false), and the server is authoritative — so it sends codes, not
  // rules, and the client never learns which plan a promo targets.
  //
  // eachEl, not byField: Webflow duplicates elements for its mobile layout, and byField is
  // a single-match querySelector. That exact bug already shipped once on the Zoom and
  // Telegram links (see setLink).
  function renderPromos(promos) {
    promos = promos || [];

    // The API used to send a flat array of code strings and now sends {code, pages}
    // objects. Both are accepted because the two halves deploy separately: portal.js is
    // cached by Webflow and a browser holding yesterday's copy will call today's API. Taking
    // only the new shape would blank every promo for the length of that cache.
    var pagesByCode = {};
    for (var i = 0; i < promos.length; i++) {
      var entry = promos[i];
      if (typeof entry === 'string') pagesByCode[entry] = null; // legacy: no page rule
      else if (entry && entry.code) pagesByCode[entry.code] = entry.pages || [];
    }

    eachEl('[data-promo]', function (el) {
      var code = el.getAttribute('data-promo');

      // No live rule for this code — stays hidden. This is the load-bearing default
      // described above, and a mistyped attribute lands here.
      if (!code || !Object.prototype.hasOwnProperty.call(pagesByCode, code)) return hide(el);

      var pages = pagesByCode[code];
      if (pages === null) return show(el); // legacy payload: no page dimension to apply

      // Not inside a page wrapper: nothing to match against, so treat it as page-agnostic
      // and let the plan rules alone decide. closest() is guarded for older browsers.
      var wrapper = el.closest ? el.closest('[data-promo-page]') : null;
      if (!wrapper) return show(el);

      var page = wrapper.getAttribute('data-promo-page');
      if (page && pages.indexOf(page) !== -1) show(el);
      else hide(el);
    });

    // Now the wrapper itself, once every block inside it has been decided.
    //
    // Two things depend on this running LAST. Marking the wrapper hidden is what stops the
    // flash — the row cannot paint before the API answers, because nothing reveals it until
    // this line — and nothing else in the file would ever have cleared that class, so a
    // hidden wrapper previously meant no promo ever appeared on any page.
    //
    // A wrapper whose blocks were all rejected stays hidden rather than opening as an empty
    // row: it is usually a flex/grid parent with its own gap and padding, so revealing it
    // empty leaves a band of blank space where an offer used to be. That is the case a
    // member with every plan hits — exactly the person who should see nothing here.
    eachEl('[data-promo-page]', function (wrap) {
      var blocks = wrap.querySelectorAll('[data-promo]');
      var anyVisible = false;
      for (var b = 0; b < blocks.length; b++) {
        if (blocks[b].style.display !== 'none') anyVisible = true;
      }
      if (anyVisible) show(wrap);
      else hide(wrap);
    });
  }

  // ===== Buy the audio membership, without leaving the page =====

  // The Stripe price for SYS Society. A price id, not a plan id — checkout is priced, and
  // purchasePlansWithCheckout takes prc_*, while the PLANS registry above matches pln_*.
  // They are different identifiers for the same product and are not interchangeable.
  //
  // ⚠️ TEST PRICE. This is the ONE line where this file deliberately differs from
  // portal.js — a $1 price on the same plan (pln_sys-society-6h2m809m5), so the buy flow
  // can be proved end to end for a dollar instead of the $33/mo founding-member price.
  // Because it is the same plan, a test purchase grants the same entitlement, which is
  // what makes the gating check meaningful rather than a simulation.
  //
  // portal.js keeps the real price and is what the live page must load. When the test is
  // done, re-sync and the divergence disappears:
  //
  //     cp public/portal.js public/portal.staging.js
  //
  // `diff public/portal.js public/portal.staging.js` should report exactly this one hunk
  // and nothing else — any other difference means an edit landed in one file only.
  var SYS_SOCIETY_PRICE_ID = 'prc_test-4c30oup';

  /**
   * Wire the promo card's buy button to Memberstack checkout.
   *
   * The button is deliberately NOT a data-ms-price attribute in Webflow: that would hand
   * the element to Memberstack's own click handler, competing with the show/hide the rest
   * of this file does. Driving it here keeps one owner.
   *
   * Called once from init(), never from renderPromos — that runs on every load, and
   * re-binding would stack listeners and fire checkout several times per click.
   *
   * Note purchasePlansWithCheckout does nothing at all for a logged-out visitor. Inside the
   * portal that is fine, since gateAndLoad has already resolved a member before init runs.
   * A public page needs the save-price-then-resume-after-login dance instead.
   */
  function initBuyButtons() {
    // eachEl, not byField: Webflow duplicates elements for its mobile layout, and a
    // single-match querySelector would leave the mobile button dead. Same bug as setLink.
    eachEl('[data-field="sys-society-buy-button"]', function (btn) {
      btn.addEventListener('click', function (e) {
        // The button is an anchor in Webflow; without this the page navigates away mid-checkout.
        e.preventDefault();

        if (!window.$memberstackDom || !window.$memberstackDom.purchasePlansWithCheckout) {
          console.error('[portal] Memberstack checkout is unavailable.');
          return;
        }

        window.$memberstackDom
          .purchasePlansWithCheckout({
            priceId: SYS_SOCIETY_PRICE_ID,
            returnUrl: window.location.href
          })
          .catch(function (err) {
            console.error('[portal] audio membership checkout failed:', err);
          });
      });
    });
  }

  function loadPortal(token) {
    if (!token) {
      showError('You must be signed in to view your portal.');
      return;
    }

    fetch(API_URL, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json'
      }
    })
      .then(function (response) {
        if (response.status === 401) {
          if (previewToken()) {
            forgetPreview();
            throw new PortalError(
              'This preview link has expired. Open a new one from the client page in the dashboard.'
            );
          }
          throw new PortalError('Your session has expired. Please sign in again.');
        }
        // The API no longer 404s for a member without a client record — that member is the
        // upsell audience and gets an empty payload with promos instead. This branch stays
        // as a fallback for a genuine missing route or an older deployment.
        if (response.status === 404) {
          throw new PortalError(
            'We couldn\'t find your coaching portal. Please contact your coach.'
          );
        }
        if (!response.ok) {
          throw new PortalError('Something went wrong loading your portal.');
        }
        return response.json();
      })
      .then(function (data) {
        render(data);
      })
      .catch(function (err) {
        showError(
          err && err.isPortalError
            ? err.message
            : 'Something went wrong loading your portal.'
        );
        if (!(err && err.isPortalError)) console.error('[portal]', err);
      });
  }

  // The token is taken out of the address bar as soon as it is read and kept for this tab
  // only, so it is not left in browser history or picked up by anything that reports page
  // URLs. Everything here is wrapped: a mangled link or blocked storage must degrade to "no
  // preview", never to a portal that fails to load for a real member.
  var PREVIEW_KEY = 'portal-preview';
  var activePreview = null;

  function previewToken() {
    if (activePreview !== null) return activePreview;
    var value = '';
    try {
      var match = /[?&]preview=([^&#]+)/.exec(window.location.search);
      if (match) {
        value = decodeURIComponent(match[1]);
        var rest = window.location.search
          .replace(/([?&])preview=[^&#]*&?/, '$1')
          .replace(/[?&]$/, '');
        window.history.replaceState(null, '', window.location.pathname + rest + window.location.hash);
        window.sessionStorage.setItem(PREVIEW_KEY, value);
      } else {
        value = window.sessionStorage.getItem(PREVIEW_KEY) || '';
      }
    } catch (e) {
      /* fall through with whatever was read */
    }
    activePreview = value.indexOf('preview.') === 0 ? value : '';
    return activePreview;
  }

  // An expired preview must not keep hijacking this tab's later, ordinary visits.
  function forgetPreview() {
    try {
      window.sessionStorage.removeItem(PREVIEW_KEY);
    } catch (e) {
      /* nothing to forget */
    }
  }

  // Says plainly that this is not the viewer's own portal, so a preview left open in a tab
  // is never mistaken for the real thing. Built here because it is an admin tool, not
  // something Lindsay should have to design into the member page.
  function showPreviewBanner() {
    var bar = document.createElement('div');
    bar.textContent =
      'Preview: you are viewing this portal as a client. Read-only; the link stops working after 15 minutes.';
    bar.style.cssText =
      'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;' +
      'background:#3b1d4a;color:#fff;font:14px/1.4 system-ui,sans-serif;text-align:center;';
    document.body.appendChild(bar);
  }

  function PortalError(message) {
    this.message = message;
    this.isPortalError = true;
  }
  PortalError.prototype = Object.create(Error.prototype);

  function init() {
    hideAll();
    injectPlayerStyles();
    watchViewport();
    initModal();
    initTabs();
    initBuyButtons();

    // An admin's "view as this client" link (dashboard → client page). The token stands in
    // for the member login on this one request; the server decides whose data it names, and
    // refuses it once it has expired.
    var preview = previewToken();
    if (preview) {
      showPreviewBanner();
      loadPortal(preview);
      return;
    }

    if (!window.$memberstackDom || !window.$memberstackDom.getMemberCookie) {
      showError('Membership service is unavailable. Please try again later.');
      console.error('[portal] window.$memberstackDom.getMemberCookie is not available.');
      return;
    }

    var token = window.$memberstackDom.getMemberCookie();

    if (token && typeof token === 'string') {
      loadPortal(token);
    } else {
      Promise.resolve(token)
        .then(function (resolvedToken) {
          loadPortal(resolvedToken);
        })
        .catch(function (err) {
          showError('Membership service is unavailable. Please try again later.');
          console.error('[portal] getMemberCookie() rejected:', err);
        });
    }
  }

  // Is this panel actually on the page being looked at right now?
  //
  // Counts the same three ways eachById reveals — id, data-field, data-panel — so a panel
  // built any of those ways is found. Anything else would call a real panel missing and
  // show the upsell on top of it.
  function panelOnPage(id) {
    if (!id) return false;
    var found = false;
    eachById(id, function () { found = true; });
    return found;
  }

  // Open whatever the current PLANS[] state says should be open. Called once the server has
  // answered — or from the error path, so a failed fetch still resolves the page.
  function revealFromPlans() {
    pendingReveal = false;
    var anyHeld = false;
    for (var i = 0; i < PLANS.length; i++) {
      // The panel must be HELD and PRESENT HERE to count.
      //
      // Presence is the half that was missing, and it only shows up once the plans stop
      // sharing a page. The challenge lives on its own page, so a challenge member on the
      // coaching page held a panel that is not in this DOM: nothing opened, and the upsell
      // was suppressed on account of it. That is the blank-page failure — the one member
      // who is definitely buying things is shown no offer at all.
      //
      // Asking the DOM rather than maintaining a page→panel map means a panel can move
      // pages in Webflow, or be split across them, with no code change here.
      if (PLANS[i].panelId && PLANS[i].has && panelOnPage(PLANS[i].panelId)) anyHeld = true;
      eachById(PLANS[i].panelId, PLANS[i].has ? show : hide);
    }
    if (anyHeld) eachById('portal-upsell', hide);
    else eachById('portal-upsell', show);
    initTabs();
  }

  function gateAndLoad() {
    window.$memberstackDom.getCurrentMember().then(function (result) {
      try {
        var member = result && result.data;

        // FIX: the gate containers are IDs in Webflow, not data-field attributes.
        var i;

        eachById('portal-upsell', hide);
        for (i = 0; i < PLANS.length; i++) {
          eachById(PLANS[i].panelId, hide);
        }

        if (!member) {
          eachById('portal-upsell', show);
          return;
        }

        // Only ACTIVE, non-terminal connections count. Memberstack keeps cancelled and
        // expired connections on the member, so a plain planId check kept showing paid
        // panels to someone whose plan had lapsed — and disagreed with the server and
        // /reconcile, which both filter them out (see lib/memberstack.ts).
        // A lapsed member keeps their account and simply sees the upsell again.
        // Note the asymmetry with the server (lib/memberstack.ts), which requires
        // active === true. That's the Admin SDK, where `active` is a documented boolean.
        // This is $memberstackDom, a different SDK whose payload we can't verify from the
        // repo — so treat `active` as disqualifying only when it is EXPLICITLY false. If the
        // DOM SDK omits the field, members keep access rather than all being locked out;
        // the server-side gate in /api/portal is the authoritative check either way.
        var conns = member.planConnections || [];
        var plans = [];
        for (var ci = 0; ci < conns.length; ci++) {
          var conn = conns[ci];
          if (!conn || !conn.planId) continue;
          if (conn.active === false) continue;
          if (/cancel|expired/i.test(conn.status || '')) continue;
          plans.push(conn.planId);
        }

        // Resolve every plan from the registry rather than two hardcoded lookups.
        for (i = 0; i < PLANS.length; i++) {
          PLANS[i].has = plans.indexOf(PLANS[i].planId) !== -1;
          var alts = PLANS[i].altPlanIds || [];
          for (var ai = 0; ai < alts.length; ai++) {
            if (plans.indexOf(alts[ai]) !== -1) PLANS[i].has = true;
          }
        }

        // The upsell asks "is any PANEL going to appear?", not "does this member hold
        // anything". A member whose only plan is the audio membership reveals no panel, so
        // counting it here would hide the upsell and leave them looking at an empty page.
        var panelled = panelPlans();
        var anyHeld = false;
        for (i = 0; i < panelled.length; i++) {
          if (panelled[i].has) anyHeld = true;
        }

        // No plans at all is not an error state — it is the funnel. The member keeps their
        // account and sees the upsell, which is how they buy their way in.
        //
        // Note this does NOT return early any more. It used to, which meant the one member
        // who most needs to see an offer never loaded any data — and so never got a promo.
        // init() still runs; the panels stay hidden because none are held, and the fetch
        // exists to populate the upsell.
        // NOTHING is revealed here any more — not the panels, not the upsell.
        //
        // This pass reads $memberstackDom, which is a guess: it is the browser's view of the
        // member, and the server is authoritative. Opening panels on the guess and letting
        // applyServerPlans correct it a moment later is precisely the flash the hidden class
        // exists to prevent — worse than the original one, because it flashes empty panels
        // that then close.
        //
        // So the reveal waits for the fetch, which is the only thing that actually knows.
        // The plans worked out above are still kept on PLANS[] for initTabs and for
        // applyServerPlans to compare against.
        //
        // The risk in deferring is a page that never reveals anything if the fetch fails.
        // That is covered: every failure path calls showError, and revealFromPlans runs from
        // there too, so a member whose data could not load still gets their panels or the
        // upsell rather than a blank page.
        pendingReveal = true;

        // Single fetch drives every panel — init() handles tabs + data load + promos
        init();
      } catch (err) {
        console.error('[portal] gateAndLoad inner error:', err);
        showError('Something went wrong loading your portal.');
      }
    }).catch(function (err) {
      console.error('[portal] getCurrentMember() rejected:', err);
      showError('Something went wrong loading your portal.');
    });
  }

  /**
   * Wait for Memberstack before doing anything.
   *
   * gateAndLoad() calls window.$memberstackDom.getCurrentMember() on its first line, and
   * used to run straight off DOMContentLoaded. Memberstack attaches $memberstackDom from
   * its own async script, which frequently lands AFTER DOMContentLoaded — so the very
   * first statement threw TypeError on undefined, outside the try/catch that guards the
   * body, and the page sat there with nothing shown and no message. Load order on the
   * Webflow page decided whether the portal worked, which is why it could look fine one
   * reload and dead the next.
   *
   * Polling rather than an event: Memberstack exposes no documented ready hook, and this
   * is the same approach their own snippets use.
   */
  var MS_POLL_MS = 100;
  var MS_TIMEOUT_MS = 10000;

  function whenMemberstackReady(callback) {
    var waited = 0;
    (function check() {
      if (window.$memberstackDom && window.$memberstackDom.getCurrentMember) {
        callback();
        return;
      }
      waited += MS_POLL_MS;
      if (waited >= MS_TIMEOUT_MS) {
        // Say so rather than failing silently. If Memberstack never loads, the member is
        // looking at a blank panel with no idea why — and neither would we.
        console.error(
          '[portal] Memberstack ($memberstackDom) did not load within ' +
            MS_TIMEOUT_MS / 1000 +
            's. Check that the Memberstack script is on this page and loads before portal.js.',
        );
        showError('Membership service is unavailable. Please refresh the page.');
        return;
      }
      setTimeout(check, MS_POLL_MS);
    })();
  }

  function start() {
    whenMemberstackReady(gateAndLoad);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
