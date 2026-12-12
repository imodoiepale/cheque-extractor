"""
Rebuild the Chrome Web Store screenshots (1280x800 JPEG, no alpha) from the
REAL side panel: sidepanel.html/.css/.js rendered in headless Chrome, with
stub.js standing in for the extension API and feeding fictional demo data.

    python chrome-extension/store-assets/shots/build.py

Re-run after any side panel change so the store never shows an old look.
"""
import os, re, subprocess, io
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = os.path.abspath(os.path.join(HERE, '..', '..'))
REPO = os.path.dirname(EXT)
OUT = os.path.join(HERE, '..', 'screenshots')
CHROME = r'C:\Program Files\Google\Chrome\Application\chrome.exe'
LOGO = os.path.join(REPO, 'frontend', 'public', 'brand', 'kyriq-logo-white.svg').replace('\\', '/')

# scene, file name, headline, sub, bullets, what the panel does on load
SCENES = [
    ('impact', 'kyriq-1-impact', 'Scale Your Firm. Not Your Workload.',
     'Automated check reconciliation for QuickBooks Online. Eliminate repetitive manual work and give your team more time for higher-value accounting services.',
     ['Reduce manual labor and operational costs', 'Increase client capacity without increasing headcount', 'Improve accuracy, efficiency and consistency'],
     "document.querySelector('.pill[data-status=matched]').click()"),
    ('approve', 'kyriq-2-bulk-approval', 'One Click. Bulk Approval. Complete Control.',
     'Approve matched checks in a single action and automatically update their cleared status in QuickBooks Online.',
     ['Eliminate individual transaction clearing', 'Approve verified matches in bulk', 'Maintain complete control over every approval'],
     "document.querySelector('#btn-bulk-approve').click()"),
    ('match', 'kyriq-3-matching', 'Intelligent Matching. Without the Manual Work.',
     'Kyriq automatically compares extracted check information against QuickBooks Online transactions, identifying matches and uncovering discrepancies.',
     ['Automatically compares critical check details', 'Confidence scoring for every comparison', 'Identifies duplicates, discrepancies and missing transactions'], ''),
    ('review', 'kyriq-4-exceptions', 'Review the Exceptions. Not Every Transaction.',
     'Stop spending valuable time verifying transactions that already match. Kyriq directs your attention to the checks that actually require your expertise.',
     ['Instantly identify transactions requiring attention', 'Review and correct discrepancies', 'Maintain a complete approval history'],
     "document.querySelector('.pill[data-status=discrepancy]').click()"),
    ('upload', 'kyriq-5-upload', 'One Bank Statement. Every Check. Automatically.',
     'Upload your bank statement PDF and let Kyriq intelligently identify and extract check information without manual data entry.',
     ['Upload complete, multi-page bank statements', 'Recognizes handwritten and printed checks', 'Extracts check numbers, amounts, dates and payees'],
     "document.querySelector('.tab[data-tab=upload]').click()"),
]


def harness():
    import json
    acts = json.dumps({sc[0]: sc[5] for sc in SCENES})
    html = open(os.path.join(EXT, 'sidepanel', 'sidepanel.html'), encoding='utf-8').read()
    html = html.replace('href="sidepanel.css"', 'href="../../sidepanel/sidepanel.css"')
    html = html.replace('"../icons/', '"../../icons/')
    html = re.sub(r'<script src="sidepanel.js"></script>',
                  '<script src="stub.js"></script><script src="../../sidepanel/sidepanel.js"></script>'
                  '<script>window.addEventListener("load",()=>setTimeout(()=>{try{%s}catch(e){}},1200))</script>'
                  % ("eval((%s)[location.hash.slice(1)]||'')" % acts), html)
    return html


def stage(scene, head, sub, bullets):
    lis = ''.join(f'<li>{b}</li>' for b in bullets)
    return f'''<!doctype html><html><head><meta charset="utf-8"><style>
*{{box-sizing:border-box;margin:0}}
body{{width:1280px;height:800px;overflow:hidden;font-family:"Segoe UI",system-ui,sans-serif;color:#fff;
 background:radial-gradient(120% 140% at 10% 0%,#6366f1 0%,#4338ca 45%,#0b1020 100%);display:flex;align-items:center;gap:64px;padding:0 72px}}
.copy{{flex:1}} .logo{{height:40px;margin-bottom:44px}}
h1{{font-size:42px;line-height:1.12;font-weight:700;letter-spacing:-.5px;margin-bottom:20px}}
p{{font-size:19px;line-height:1.45;color:#dfe1ff;margin-bottom:28px;max-width:560px}}
ul{{list-style:none;padding:0}} li{{font-size:18px;color:#eef;margin:12px 0;padding-left:34px;position:relative}}
li:before{{content:"";position:absolute;left:0;top:3px;width:20px;height:20px;border-radius:50%;background:#22c55e
 url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'%3E%3Cpath d='M5 10.5l3 3 7-7' stroke='white' stroke-width='2.4' fill='none' stroke-linecap='round'/%3E%3C/svg%3E")}}
.panel{{width:420px;height:704px;border-radius:14px;overflow:hidden;background:#fff;box-shadow:0 30px 80px rgba(0,0,0,.45);flex:none}}
iframe{{width:420px;height:704px;border:0;display:block}}
.demo{{position:absolute;right:16px;bottom:10px;font-size:12px;color:rgba(255,255,255,.55)}}
</style></head><body>
<div class="copy"><img class="logo" src="file:///{LOGO}"><h1>{head}</h1><p>{sub}</p><ul>{lis}</ul></div>
<div class="panel"><iframe src="harness.html#{scene}"></iframe></div>
<div class="demo">Demo data</div></body></html>'''


def main():
    open(os.path.join(HERE, 'harness.html'), 'w', encoding='utf-8').write(harness())
    os.makedirs(OUT, exist_ok=True)
    for scene, name, head, sub, bullets, action in SCENES:
        page = os.path.join(HERE, f'_stage_{scene}.html')
        html = stage(scene, head, sub, bullets)
        open(page, 'w', encoding='utf-8').write(html)
        png = os.path.join(HERE, f'_{scene}.png')
        subprocess.run([CHROME, '--headless=new', '--disable-gpu', '--hide-scrollbars', '--allow-file-access-from-files',
                        '--virtual-time-budget=6000', '--window-size=1280,800', f'--screenshot={png}',
                        'file:///' + page.replace('\\', '/')], check=True, capture_output=True, timeout=90)
        im = Image.open(png).convert('RGB').crop((0, 0, 1280, 800))
        dest = os.path.join(OUT, f'{name}-1280x800.jpg')
        im.save(dest, 'JPEG', quality=92)
        os.remove(png); os.remove(page)
        print('wrote', dest, im.size)


def og_card():
    src = os.path.join(OUT, 'kyriq-3-matching-1280x800.jpg')
    im = Image.open(src).resize((1200, 750), Image.LANCZOS).crop((0, 60, 1200, 690))
    dest = os.path.join(REPO, 'frontend', 'public', 'landing', 'og-card-1200x630.jpg')
    im.save(dest, 'JPEG', quality=86, optimize=True)
    print('wrote', dest, im.size, os.path.getsize(dest) // 1024, 'KB')


if __name__ == '__main__':
    main()
    og_card()
