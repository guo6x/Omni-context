"""Check the static production UI without a client, network, or personal files.

Run with --evidence NEW_DIR after a desktop export. All files, IPC and
responses are in-memory fixtures. No Brain process or file dialog is used.
"""
import argparse
import json
from pathlib import Path
from urllib.parse import urlsplit, unquote

from playwright.sync_api import expect, sync_playwright


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--evidence', type=Path, required=True)
    parser.add_argument('--browser', type=Path, help='Optional installed Chromium/Edge executable')
    args = parser.parse_args()
    root = (Path(__file__).resolve().parents[1] / 'out').resolve(strict=True)
    if not (root / 'index.html').is_file():
        raise FileNotFoundError('Build the production export first')
    args.evidence.mkdir(parents=True, exist_ok=False)
    writes, errors, blocked = [], [], []
    source = dict(version=1, exportedAt='2026-08-03T04:00:00Z', mode='replace',
                  entities=[{'id': 'sample', 'name': '合成笔记'}], relationships=[],
                  coreMemory=[], archivalMemory=[], notifications=[])

    def guard(route):
        request = route.request
        url = urlsplit(request.url)
        if url.hostname == 'omni.invalid' and request.method == 'GET':
            file = (root / (unquote(url.path.lstrip('/')) or 'index.html')).resolve()
            if root in file.parents and file.is_file():
                route.fulfill(path=str(file))
            else:
                route.fulfill(status=404, body='')
            return
        if url.hostname != '127.0.0.1' or url.port != 39773:
            blocked.append(url.hostname)
            route.abort()
            return
        responses = {'/health': {'status': 'ok'}, '/api/notifications': [],
                     '/api/graph/context': {'entities': [], 'relationships': [], 'total': 0},
                     '/api/settings/llm': {'success': True}, '/api/discussions': []}
        if url.path == '/api/admin/import' and request.method == 'POST':
            writes.append(request.post_data_json['mode'])
            if len(writes) < 3:
                responses[url.path] = {'mode': writes[-1], 'imported': {'entities': 1}}
            # The third write returns 200 but no receipt. It must not be replayed.
        route.fulfill(json=responses.get(url.path, {}), headers={
            'Access-Control-Allow-Origin': 'https://omni.invalid',
            'Access-Control-Allow-Headers': 'Authorization,Content-Type',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'})

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=args.browser,
                                     args=['--disable-background-networking', '--disable-sync', '--no-first-run'])
        ctx = browser.new_context(locale='zh-CN', service_workers='block', reduced_motion='reduce',
                                  viewport={'width': 1180, 'height': 780})
        ctx.route('**/*', guard)
        if hasattr(ctx, 'route_web_socket'):
            ctx.route_web_socket('**/*', lambda ws: ws.close())
        ctx.add_init_script("""(() => {
          if (location.hostname !== 'omni.invalid') return;
          window.__OMNI_BRAIN_PORT__ = 39773;
          localStorage.setItem('omnicontext_language', 'zh');
          localStorage.setItem('omni_onboarded', 'true');
          localStorage.setItem('omni_onboarded_v2', 'true');
          window.__TAURI_METADATA__ = {__currentWindow:{label:'main'}, __windows:[{label:'main'}]};
          let generation = 0;
          window.__TAURI_IPC__ = m => {
            let v = null;
            if (m.cmd === 'invalidate_capture_policy') v = ++generation;
            if (m.cmd === 'get_local_api_token') v = 'synthetic-only';
            if (m.cmd === 'tauri' && m.message?.cmd === 'listen') v = 1;
            if (m.cmd === 'tauri' && m.message?.cmd === 'getAppVersion') v = '0.1.2';
            if (m.cmd === 'get_system_status') v = {brain_server_running:true};
            if (m.cmd === 'load_import_recovery') v = '[]';
            if (m.cmd === 'get_pending_import_jobs') v = [];
            queueMicrotask(() => window['_'+m.callback]?.(v));
          };
        })()""")
        page = ctx.new_page()
        page.on('pageerror', lambda err: errors.append(type(err).__name__))
        page.on('dialog', lambda dlg: (errors.append('unexpected native confirmation'), dlg.dismiss()))
        page.set_default_timeout(25000)
        by = page.get_by_test_id

        def select(data=source):
            by('backup-file').set_input_files({'name': '合成项目备份.json', 'mimeType': 'application/json',
                                               'buffer': json.dumps(data, ensure_ascii=False).encode('utf-8')})

        def shot(label):
            page.wait_for_timeout(220)
            assert page.evaluate("Array.from(document.querySelectorAll('[role=dialog]')).every(d=>d.scrollWidth<=d.clientWidth+1)")
            page.screenshot(path=str(args.evidence / (label + '.png')), animations='disabled')

        try:
            page.goto('https://omni.invalid/', wait_until='domcontentloaded', timeout=90000)
            expect(by('startup-splash')).to_be_hidden(timeout=40000)
            page.get_by_role('button', name='设置', exact=True).click()
            by('settings-tab-data').click()
            select({'version': 2, 'mode': 'replace'})
            expect(by('restore-result')).to_have_attribute('role', 'alert')
            expect(by('restore-merge')).to_have_count(0)
            select()
            expect(by('restore-cancel')).to_be_focused()
            by('restore-cancel').click()
            expect(by('restore-merge')).to_have_count(0)
            select()
            by('restore-replace').click()
            expect(by('restore-confirm-replace')).to_be_disabled()
            expect(by('restore-cancel')).to_be_focused()
            page.keyboard.press('Escape')
            expect(by('restore-cancel')).to_have_count(0)
            expect(by('backup-file')).to_have_count(1)
            assert writes == []
            shot('data-wide')
            select()
            by('restore-merge').dblclick()
            expect(by('restore-result')).to_have_attribute('role', 'status')
            assert writes == ['merge']
            page.set_viewport_size({'width': 390, 'height': 480})
            by('restore-result').scroll_into_view_if_needed()
            shot('data-narrow')
            page.evaluate('window.getSelection()?.removeAllRanges()')
            select()
            by('restore-replace').click()
            expect(by('restore-confirm-replace')).to_be_disabled()
            expect(by('restore-cancel')).to_be_focused()
            shot('replace-narrow')
            page.locator('[role=dialog] [role=dialog]').get_by_role('checkbox').check()
            by('restore-confirm-replace').click()
            expect(by('restore-result')).to_have_attribute('role', 'status')
            assert writes == ['merge', 'replace']
            select()
            by('restore-merge').click()
            expect(by('restore-result')).to_contain_text('尚未确认')
            page.wait_for_timeout(600)
            assert writes == ['merge', 'replace', 'merge'] and not errors and not blocked, (writes, errors, blocked)
            proof = dict(fixture_only=True, writes=writes, blocked=blocked, page_errors=errors, passed=True)
            (args.evidence / 'result.json').write_text(json.dumps(proof, indent=2), encoding='utf-8')
            print(json.dumps(proof))
        except BaseException:
            page.screenshot(path=str(args.evidence / 'diagnostic.png'))
            raise
        finally:
            ctx.close()
            browser.close()


if __name__ == '__main__':
    main()
