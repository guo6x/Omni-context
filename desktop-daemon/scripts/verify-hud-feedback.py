"""Offline smoke test for static desktop UI. No Tauri process, models or operating-system input."""
import argparse
import json
import os
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = (Path(__file__).resolve().parents[1] / "out").resolve()
URL = "https://omni.invalid/"
INIT = """() => {
  if (location.hostname !== "omni.invalid") return;
  const query = new URLSearchParams(location.search);
  const label = query.get('window') || 'main';
  window.__OMNI_BRAIN_PORT__ = 39773;
  localStorage.setItem('omnicontext_language', query.get('lang') || 'zh');
  localStorage.setItem('omni_onboarded','true');
  localStorage.setItem('omni_onboarded_v2','true');
  const keyboardShortcuts = query.has('custom') ? [
    {id:'precipitate',current:'ctrl+alt+f10'},
    {id:'toggleHUD',current:'ctrl+alt+arrowleft'},
  ] : undefined;
  localStorage.setItem('omnicontext-settings',JSON.stringify({keyboardShortcuts,behavior:{
    capturePaused:true, defaultFloatingHUD:query.has('pinned'), autoHUD:query.has('auto')
  }}));
  const state = window.fixture = {events: [], handlers: {}, visible: false, calls: [], gen:0};
  window.__TAURI_METADATA__ = {__currentWindow:{label},__windows:[{label:'main'},{label:'hud'}]};
  state.fire = (event,payload,source=null) => {
    const handler = state.handlers[event];
    if (!handler) throw new Error('Missing fixture listener: '+event);
    // Tauri 1 routes to the target WebView, then filters by the sender.
    if (handler.source && source && handler.source !== source) return;
    window['_'+handler.id]({event,id:handler.id,windowLabel:source,payload});
  };
  window.__TAURI_IPC__ = m => {
    let value = null, error = false;
    const msg = m.message;
    if (m.__tauriModule === 'Window') {
      if (msg?.data?.label === 'hud') {
        const kind = msg.data.cmd.type;
        if (kind === 'isVisible') value = state.visible;
        if (kind === 'show' || kind === 'hide') state.calls.push('unexpected:' + kind);
      }
    } else if (m.cmd === 'set_hud_visibility') {
      if (typeof m.visible !== 'boolean' || (label !== 'main' && m.visible)) {
        state.calls.push('unexpected:visibility');
        error = true;
      } else {
        state.visible = m.visible;
        state.calls.push(m.visible ? 'show' : 'hide');
      }
    } else if (m.__tauriModule === 'Event') {
      if (msg.cmd === 'listen') {
        state.handlers[msg.event] = {id:msg.handler, source:msg.windowLabel};
        value = msg.handler;
      } else if (msg.cmd === 'emit' && msg.event.startsWith('hud-')) {
        state.events.push({target:msg.windowLabel,event:msg.event,data:msg.payload});
      }
    } else if (m.cmd === 'invalidate_capture_policy') value = ++state.gen;
    else if (m.cmd === 'sync_capture_policy') error = m.expectedGeneration !== state.gen || !m.capturePaused;
    else if (m.cmd === 'get_local_api_token') value = 'synthetic';
    else if (m.cmd === 'load_import_recovery') value = '[]';
    else if (m.cmd === 'get_pending_import_jobs') value = [];
    else if (m.cmd === 'get_system_status') value = {brain_server_running:true,udp_listener_running:false,last_event:null};
    else if (!['tauri','register_global_shortcuts','set_close_behavior'].includes(m.cmd)) {
      state.calls.push('unexpected:' + m.cmd);
      error = true;
    }
    queueMicrotask(()=>window['_'+(error?m.error:m.callback)]?.(error?'fixture denied':value));
  };
}"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--evidence', required=True, type=Path)
    ap.add_argument('--help-only', action='store_true', help='Check the keyboard shortcut guide in isolation')
    ap.add_argument('--browser-executable', type=Path,
                    default=Path(os.getenv('ProgramFiles(x86)', '')) / 'Microsoft/Edge/Application/msedge.exe')
    args = ap.parse_args()
    args.evidence.mkdir(exist_ok=False, parents=True)
    assert (ROOT / 'index.html').is_file()
    failures, errors, checks = [], [], []
    api = {'/health': {'status':'ok'}, '/api/notifications': [],
           '/api/graph/context': {'entities':[], 'relationships':[], 'total':0},
           '/api/settings/llm': {'success':True}, '/api/discussions': []}

    def route(r):
        u = urlsplit(r.request.url)
        if u.scheme == 'https' and u.hostname == 'omni.invalid':
            path = (ROOT / (unquote(u.path.lstrip('/')) or 'index.html')).resolve()
            if ROOT in path.parents and path.is_file():
                return r.fulfill(path=path)
        if u.hostname == '127.0.0.1' and u.port == 39773 and u.path in api:
            return r.fulfill(json=api[u.path], headers={'Access-Control-Allow-Origin': URL[:-1],
                             'Access-Control-Allow-Headers':'*', 'Access-Control-Allow-Methods':'*'})
        failures.append(u.path if u.hostname in ['omni.invalid', '127.0.0.1'] else 'external')
        r.abort()

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=str(args.browser_executable),
                                     args=['--no-first-run', '--disable-background-networking',
                                           '--disable-component-update', '--disable-sync'])
        context = browser.new_context(locale='zh-CN', service_workers='block', reduced_motion='reduce')
        context.route('**/*', route)
        context.add_init_script('(' + INIT + ')()')
        page = context.new_page()
        page.on('pageerror', lambda e: errors.append(type(e).__name__))
        page.set_default_timeout(12000)

        def home(query):
            page.goto(URL+'?'+query, wait_until='domcontentloaded')
            expect(page.get_by_test_id('startup-splash')).to_be_hidden()
            expect(page.get_by_test_id('header-privacy')).to_have_attribute('data-state','paused')
            page.wait_for_function("fixture.handlers['global-shortcut']")
            page.wait_for_timeout(200)

        def shortcut():
            page.evaluate("fixture.fire('global-shortcut','precipitate')")
            page.wait_for_timeout(180)

        def verify(name, events):
            calls = page.evaluate('fixture.calls')
            assert calls == events, (name, calls, events)
            assert not failures and not errors, (failures, errors)
            checks.append(name)
            print('PASS',name,flush=True)

        def check_help():
            for lang, button, title, menu, close in [
                ('zh', '查看完整快捷键', '快捷键帮助', '帮助', '关闭'),
                ('en', 'See all shortcuts', 'Shortcut Help', 'Help', 'Close'),
            ]:
                page.set_viewport_size({'width':1024,'height':640})
                home('lang='+lang)
                page.wait_for_load_state('networkidle')
                trigger = page.get_by_role('button', name=button, exact=True)
                trigger.click()
                panel = page.get_by_role('dialog', name=title, exact=True)
                dismiss = panel.get_by_role('button', name=close, exact=True)
                expect(dismiss).to_be_focused()
                keys = panel.locator('kbd')
                expect(keys).to_have_text(['Ctrl+Shift+P','Ctrl+Shift+R','Ctrl+Shift+H','Ctrl+,','Ctrl+Shift+E'])
                expect(panel.locator('section').first.locator('kbd')).to_have_text('Ctrl+Shift+P')
                page.keyboard.press('Control+k')
                expect(dismiss).to_be_focused()
                page.keyboard.press('Control+Shift+h')
                expect(dismiss).to_be_focused()
                page.keyboard.press('Tab')
                scroll = panel.get_by_role('region')
                expect(scroll).to_be_focused()
                for width,height in [(1024,640),(390,480),(320,300)]:
                    page.set_viewport_size({'width':width,'height':height})
                    page.keyboard.press('Home')
                    page.wait_for_function("document.querySelector('[role=dialog] [role=region]').scrollTop===0")
                    assert panel.evaluate("""p => {
                        const b = p.getBoundingClientRect();
                        const inside = el => el.scrollWidth <= el.clientWidth + 1;
                        return b.left>=0 && b.top>=0 && b.right<=innerWidth && b.bottom<=innerHeight
                          && p.scrollHeight<=p.clientHeight+1 && inside(p) && inside(p.querySelector('[role=region]'))
                          && [...p.querySelectorAll('kbd')].every(k => inside(k) &&
                            k.clientHeight < 2*parseFloat(getComputedStyle(k).lineHeight));
                    }"""), (lang, width, height)
                    page.screenshot(path=str(args.evidence/f'help-{lang}-{width}x{height}.png'),animations='disabled')
                    page.keyboard.press('End')
                    expect(keys.last).to_be_in_viewport(ratio=1)
                    expect(dismiss).to_be_in_viewport(ratio=1)
                    verify(f'{lang} help fits, scrolls and keeps the close button at {width}x{height}', [])
                page.keyboard.press('Tab')
                expect(dismiss).to_be_focused()
                page.keyboard.press('Escape')
                expect(panel).to_have_count(0)
                expect(trigger).to_be_focused()
                page.set_viewport_size({'width':1024,'height':640})
                more = page.get_by_test_id('header-more-menu')
                more.click()
                page.get_by_role('button', name=menu, exact=True).click()
                expect(dismiss).to_be_focused()
                dismiss.click()
                expect(more).to_be_focused()
                page.keyboard.press('Shift+Slash')
                expect(dismiss).to_be_focused()
                page.keyboard.press('Shift+Slash')
                expect(panel).to_have_count(0)
                expect(more).to_be_focused()
                verify(f'{lang} keyboard toggle, Escape and focus return from both entry points', [])
            home('custom')
            page.set_viewport_size({'width':320,'height':360})
            trigger = page.get_by_role('button', name='查看完整快捷键', exact=True)
            trigger.click()
            panel = page.get_by_role('dialog', name='快捷键帮助')
            expect(panel.locator('section').first.locator('kbd')).to_have_text('Ctrl+Alt+F10')
            expect(panel.locator('section').last.locator('kbd').nth(1)).to_have_text('Ctrl+Alt+ARROWLEFT')
            expect(panel.get_by_text('Ctrl+Shift+P', exact=True)).to_have_count(0)
            assert panel.locator('kbd').evaluate_all("""keys => keys.every(k =>
                k.getBoundingClientRect().right <= innerWidth && k.scrollWidth <= k.clientWidth)""")
            page.mouse.click(3,3)
            expect(panel).to_have_count(0)
            expect(trigger).to_be_focused()
            page.keyboard.press('Control+Alt+ArrowLeft')
            page.wait_for_function("fixture.visible")
            page.keyboard.press('Control+Alt+ArrowLeft')
            page.wait_for_function("!fixture.visible")
            verify('custom chords shown and restored after outside dismissal', ['show','hide'])

        expected = 9 if args.help_only else 10
        try:
            if args.help_only:
                check_help()
                return
            feedback = {
                'zh': '捕获已暂停 · 请查看「设置 → 隐私」',
                'en': 'Capture paused · Settings → Privacy',
            }
            home('quiet')
            shortcut()
            expect(page.get_by_role('status').filter(has_text=feedback['zh'])).to_be_visible()
            verify('paused shortcut respects automatic feedback off', [])
            page.keyboard.press('Control+Shift+r')
            page.wait_for_timeout(240)
            verify('reset respects automatic feedback off', [])
            button = page.get_by_role('button', name=re.compile('悬浮 HUD'))
            button.click()
            expect(button).to_have_attribute('aria-pressed','true')
            shortcut()
            page.wait_for_function("""copy=>fixture.events.some(e=>e.event==='hud-update' &&
              e.target==='hud' && e.data.status==='warning' && e.data.message===copy)""", arg=feedback['zh'])
            verify('messages addressed to the actual HUD window', ['show'])
            page.evaluate("fixture.visible=false;fixture.fire('hud-hidden',null,'hud')")
            expect(button).to_have_attribute('aria-pressed','false')
            verify('closing the HUD resets the main control', ['show'])

            home('auto')
            shortcut()
            page.wait_for_function("fixture.calls.join(',')==='show,hide'")
            verify('temporary hint closes itself', ['show','hide'])
            shortcut()
            button.click()
            expect(button).to_have_attribute('aria-pressed','false')
            button.click()
            expect(button).to_have_attribute('aria-pressed','true')
            page.wait_for_timeout(3300)
            verify('old timeout cannot hide a manually reopened HUD', ['show','hide','show','hide','show'])

            home('auto&pinned')
            expect(button).to_have_attribute('aria-pressed','true')
            shortcut()
            page.keyboard.press('Control+Shift+r')
            page.wait_for_timeout(3300)
            verify('pinned HUD survives repeated results', ['show'])

            home('lang=en&auto')
            shortcut()
            expect(page.get_by_role('status').filter(has_text=feedback['en'])).to_be_visible()
            page.wait_for_function("""copy=>fixture.events.some(e=>e.event==='hud-update' &&
              e.target==='hud' && e.data.status==='warning' && e.data.message===copy)""", arg=feedback['en'])
            verify('English shortcut guidance reaches both surfaces', ['show'])

            page.set_viewport_size({'width':400,'height':210})
            for language, label in [('zh','注意'),('en','Warning')]:
                copy = feedback[language]
                page.goto(URL+'?window=hud&lang='+language,wait_until='domcontentloaded')
                page.wait_for_function("fixture.handlers['hud-update']")
                assert page.evaluate("fixture.handlers['hud-update'].source") == 'main', 'updates originate in main'
                page.evaluate("m=>fixture.fire('hud-update',{status:'warning',message:m},'main')",copy)
                expect(page.get_by_text(copy,exact=True)).to_be_visible()
                expect(page.get_by_text(label,exact=True)).to_be_visible()
                button = page.get_by_role('button')
                assert button.bounding_box()['width'] >= 28
                assert page.get_by_role('status').evaluate('el=>el.scrollHeight<=el.clientHeight && el.getBoundingClientRect().bottom<=innerHeight')
                assert page.get_by_text(label, exact=True).evaluate('el=>el.getBoundingClientRect().bottom<=innerHeight')
                assert page.evaluate('document.body.scrollWidth<=innerWidth&&document.body.scrollHeight<=innerHeight')
                page.screenshot(path=str(args.evidence/f'hud-{language}.png'),animations='disabled')
                button.click()
                page.wait_for_function("fixture.events.some(x=>x.event==='hud-hidden' && x.target==='main')")
                verify(language+' HUD label, fit and close', ['hide'])
        finally:
            report = {'type':'Static production bundle, headless Edge, synthetic IPC and HTTP only',
                      'checks':checks,'errors':errors,'unhandled':failures,'passed':len(checks)==expected and not failures and not errors}
            (args.evidence/'result.json').write_text(json.dumps(report,indent=2),encoding='utf8')
            context.close()
            browser.close()


if __name__ == '__main__':
    main()
