import { test, expect, type Page } from '@playwright/test';
import sharp from 'sharp';

async function ownerLogin(page: Page) {
  await page.goto('/');
  if (await page.getByRole('heading', { name: '建立你的账号' }).isVisible()) {
    await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
    await page.getByLabel('用户名').fill('小明');
    await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button', { name: '创建账号', exact: true }).click();
  } else {
    await page.getByLabel('用户名').fill('小明');
    await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function openSettings(page: Page) {
  await page.getByRole('button', { name: '外观与背景', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '背景设置', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: '导入本地图片…', exact: true })).toBeEnabled();
  return dialog;
}
async function image(format: 'png' | 'jpeg' | 'webp', width = 96, height = 48) {
  const buffer = await sharp({ create: { width, height, channels: 3, background: '#5d89b0' } }).toFormat(format).toBuffer();
  return { name: `我的 背景.${format === 'jpeg' ? 'jpg' : format}`, mimeType: `image/${format}`, buffer };
}
async function upload(page: Page, file: Awaited<ReturnType<typeof image>>) {
  await page.getByLabel('导入背景图片', { exact: true }).setInputFiles(file);
  await expect(page.locator('.background-file-name')).toContainText(file.name);
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'image');
  await expect.poll(() => page.locator('.workspace-background-canvas').evaluate((element: HTMLCanvasElement) => {
    const pixel = element.getContext('2d')!.getImageData(0, 0, 1, 1).data;
    return pixel[3];
  })).toBe(255);
}
async function record(page: Page, userId?: string) {
  return page.evaluate(async (accountId) => {
    const user = accountId ?? (await (await fetch('/api/session')).json()).user.id;
    return new Promise<{ name: string; width: number; height: number; bytes: number; type: string; sha256: string } | null>((resolve, reject) => {
      const request = indexedDB.open('tongzhou-background-images', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result, transaction = db.transaction('images', 'readonly');
        const value = transaction.objectStore('images').get(user);
        value.onsuccess = async () => {
          const saved = value.result;
          if (!saved) { resolve(null); return; }
          try {
            const digest = await crypto.subtle.digest('SHA-256', await saved.blob.arrayBuffer());
            const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
            resolve({ name: saved.name, width: saved.width, height: saved.height, bytes: saved.blob.size, type: saved.blob.type, sha256 });
          } catch (cause) { reject(cause); }
        };
        value.onerror = () => reject(value.error);
        transaction.oncomplete = () => db.close();
      };
    });
  }, userId);
}
async function holdFinalSaveDecode(page: Page) {
  await page.evaluate(() => {
    const originalDecode = window.createImageBitmap, originalPut = IDBObjectStore.prototype.put;
    const state = { decodes: 0, puts: 0, closed: 0, release: undefined as (() => void) | undefined };
    (window as any).__lateBackgroundSave = state;
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'images' || this.name === 'albums') state.puts++;
      return originalPut.apply(this, args);
    };
    window.createImageBitmap = ((...args: any[]) => {
      state.decodes++;
      // Preparation and drawing use the first two real decodes. Pause the
      // gallery's pre-save validation before either image database is mutated.
      if (state.decodes !== 3) return (originalDecode as any)(...args);
      return new Promise<ImageBitmap>((resolve, reject) => {
        (originalDecode as any)(...args).then((bitmap: ImageBitmap) => {
          const close = bitmap.close.bind(bitmap);
          Object.defineProperty(bitmap, 'close', { value: () => { state.closed++; close(); } });
          state.release = () => { state.release = undefined; resolve(bitmap); };
        }, reject);
      });
    }) as typeof window.createImageBitmap;
  });
}
async function releaseFinalSaveDecode(page: Page) {
  await page.evaluate(() => (window as any).__lateBackgroundSave.release());
  await expect.poll(() => page.evaluate(() => (window as any).__lateBackgroundSave.closed)).toBe(1);
  return page.evaluate(() => {
    const state = (window as any).__lateBackgroundSave;
    return { decodes: state.decodes, puts: state.puts, closed: state.closed };
  });
}
async function holdClearDatabaseOpen(page: Page) {
  await page.evaluate(() => {
    const originalOpen = IDBFactory.prototype.open, originalDelete = IDBObjectStore.prototype.delete;
    const success = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess')!;
    const state = { opens: 0, deletes: 0, closed: 0, release: undefined as (() => void) | undefined };
    (window as any).__lateBackgroundClear = state;
    IDBObjectStore.prototype.delete = function (...args: Parameters<IDBObjectStore['delete']>) {
      if (this.name === 'images') state.deletes++;
      return originalDelete.apply(this, args);
    };
    IDBFactory.prototype.open = function (...args: Parameters<IDBFactory['open']>) {
      const request = originalOpen.apply(this, args);
      if (args[0] !== 'tongzhou-background-images' || ++state.opens !== 1) return request;
      // The native IndexedDB connection opens normally. Delay only delivery of
      // its success event to clearBackgroundImage, before a delete is created.
      Object.defineProperty(request, 'onsuccess', {
        set(callback: ((this: IDBRequest, event: Event) => unknown) | null) {
          success.set!.call(request, function (event: Event) {
            const db = request.result, close = db.close.bind(db);
            Object.defineProperty(db, 'close', { value: () => { state.closed++; close(); } });
            state.release = () => { state.release = undefined; callback?.call(request, event); };
          });
        },
        get() { return success.get!.call(request); },
      });
      return request;
    };
  });
}
async function releaseClearDatabaseOpen(page: Page) {
  await page.evaluate(() => (window as any).__lateBackgroundClear.release());
  await expect.poll(() => page.evaluate(() => (window as any).__lateBackgroundClear.closed)).toBe(1);
  return page.evaluate(() => {
    const state = (window as any).__lateBackgroundClear;
    return { opens: state.opens, deletes: state.deletes, closed: state.closed };
  });
}
test('图片实际解码、压缩、刷新和聊天工作切换；清除后不再出现，导入零上传', async ({ page }, testInfo) => {
  await ownerLogin(page);
  const issues: string[] = [], uploads: string[] = [];
  page.on('pageerror', error => issues.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && /content security policy/i.test(message.text())) issues.push(message.text()); });
  await openSettings(page);
  const file = await image('png', 2200, 1100);
  const observe = (request: import('@playwright/test').Request) => { if (request.method() === 'POST') uploads.push(new URL(request.url()).pathname); };
  page.on('request', observe);
  await upload(page, file);
  await expect(page.locator('.background-file-name')).toContainText('1920 × 960');
  await expect(page.getByRole('button', { name: '正在处理图片…' })).toHaveCount(0);
  page.off('request', observe);
  expect(uploads).toEqual([]);
  const saved = await record(page);
  expect(saved).toMatchObject({ name: file.name, width: 1920, height: 960 });
  expect(saved!.bytes).toBeLessThanOrEqual(3 * 1024 * 1024);
  await page.getByLabel('背景明暗', { exact: true }).fill('40');
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
  await expect(page.locator('.workspace-background-canvas')).toHaveCount(1);
  await page.getByRole('navigation').getByRole('button', { name: '星织处', exact: true }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'image');
  await openSettings(page);
  await expect(page.getByLabel('背景明暗', { exact: true })).toHaveValue('40');
  expect(await record(page)).toEqual(saved);
  await page.getByRole('button', { name: '背景：深空星河', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'preset');
  await page.getByRole('button', { name: '背景：我的图片', exact: true }).click();
  await expect(page.locator('.workspace-background-canvas')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('desktop-background.png') });
  await page.getByRole('button', { name: '清除自定义图片', exact: true }).click();
  await expect(page.locator('.background-file-name')).toHaveCount(0);
  expect(await record(page)).toBeNull();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await page.reload();
  await expect(page.locator('.workspace-background-canvas')).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveAttribute('data-workspace-background');
  expect(issues).toEqual([]);
});

test('JPEG、WebP 可导入，重新选择相同文件和恢复默认仍保留自己的图片', async ({ page }) => {
  await ownerLogin(page); await openSettings(page);
  for (const format of ['jpeg', 'webp'] as const) {
    const file = await image(format);
    await upload(page, file);
    await upload(page, file);
    expect((await record(page))?.name).toBe(file.name);
  }
  await page.getByRole('button', { name: '恢复默认背景', exact: true }).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-workspace-background');
  await expect(page.getByRole('button', { name: '背景：我的图片', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '背景：我的图片', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'image');
});

test('伪装格式、损坏和超限文件均解释性拒绝并保留原背景', async ({ page }) => {
  await ownerLogin(page); await openSettings(page);
  const valid = await image('png'); await upload(page, valid);
  const saved = await record(page);
  const invalid = [
    { name: '危险.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') },
    { name: '伪装.png', mimeType: 'image/png', buffer: Buffer.from('not an image') },
    { name: '不完整.png', mimeType: 'image/png', buffer: valid.buffer.subarray(0, 40) },
    { name: '过大的文件.png', mimeType: 'image/png', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) },
    await image('png', 5000, 4100),
  ];
  for (const file of invalid) {
    await page.getByLabel('导入背景图片', { exact: true }).setInputFiles(file);
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('button', { name: '导入本地图片…', exact: true })).toBeEnabled();
    await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'image');
    expect(await record(page)).toEqual(saved);
  }
});

test('保存容量不足和清除失败保留旧图；恢复浏览器存储后可再次导入', async ({ page }) => {
  await ownerLogin(page); await openSettings(page);
  await upload(page, await image('png'));
  const saved = await record(page);
  await page.evaluate(() => {
    const prototype = IDBDatabase.prototype as any;
    prototype.__backgroundOriginalTransaction = prototype.transaction;
    prototype.transaction = function (name: string | string[], mode: IDBTransactionMode, options?: IDBTransactionOptions) {
      if (mode === 'readwrite') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return prototype.__backgroundOriginalTransaction.call(this, name, mode, options);
    };
  });
  await page.getByLabel('导入背景图片', { exact: true }).setInputFiles(await image('jpeg'));
  await expect(page.getByRole('alert')).toBeVisible();
  expect(await record(page)).toEqual(saved);
  await page.getByRole('button', { name: '清除自定义图片', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(await record(page)).toEqual(saved);
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'image');
  await page.evaluate(() => { const prototype = IDBDatabase.prototype as any; prototype.transaction = prototype.__backgroundOriginalTransaction; delete prototype.__backgroundOriginalTransaction; });
  await upload(page, await image('webp'));
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('退出和账号切换隔离背景；退出后完成的解码不显示、不覆盖原账号图片', async ({ page }) => {
  await ownerLogin(page); await openSettings(page);
  await upload(page, await image('png'));
  const saved = await record(page);
  await page.getByRole('button', { name: '完成', exact: true }).click();
  const invite = await page.evaluate(async () => {
    const session = await (await fetch('/api/session')).json();
    return (await (await fetch('/api/account-invitations', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Relay-CSRF': session.csrf }, body: JSON.stringify({ label: '背景隔离测试' }) })).json()).linkPath;
  });
  await openSettings(page);
  await page.evaluate(() => {
    const original = window.createImageBitmap;
    (window as any).__releaseBackgroundDecode = undefined;
    window.createImageBitmap = ((...args: any[]) => new Promise((resolve, reject) => {
      (window as any).__releaseBackgroundDecode = () => (original as any)(...args).then(resolve, reject);
    })) as any;
  });
  await page.getByLabel('导入背景图片', { exact: true }).setInputFiles(await image('jpeg'));
  await expect(page.getByRole('button', { name: '正在处理图片…', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseBackgroundDecode)).toBe('function');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).__releaseBackgroundDecode());
  await expect(page.locator('.workspace-background-canvas')).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveAttribute('data-workspace-background');
  await page.goto(invite);
  await expect(page.getByRole('heading', { name: '受邀加入同舟', exact: true })).toBeVisible();
  const username = `背景新账号${Date.now().toString().slice(-7)}`;
  await page.getByLabel('用户名').fill(username); await page.getByLabel('密码').fill('social12');
  await page.getByRole('button', { name: '创建账号并加入同舟', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  await openSettings(page);
  await expect(page.getByRole('button', { name: '背景：我的图片', exact: true })).toBeDisabled();
  expect(await record(page)).toBeNull();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await ownerLogin(page);
  await openSettings(page);
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'image');
  expect(await record(page)).toEqual(saved);
});

test('退出时已进入保存的最后一次真实解码，晚到结果不会写入旧账号背景', async ({ page }) => {
  await ownerLogin(page); await openSettings(page);
  await upload(page, await image('png'));
  const saved = await record(page);
  const ownerId = await page.evaluate(async () => (await (await fetch('/api/session')).json()).user.id as string);
  await holdFinalSaveDecode(page);
  await page.getByLabel('导入背景图片', { exact: true }).setInputFiles(await image('jpeg', 160, 80));
  await expect.poll(() => page.evaluate(() => typeof (window as any).__lateBackgroundSave.release)).toBe('function');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  const late = await releaseFinalSaveDecode(page);
  expect(await record(page, ownerId)).toEqual(saved);
  expect(late).toEqual({ decodes: 3, puts: 0, closed: 1 });
  await expect(page.locator('.workspace-background-canvas')).toHaveCount(0);
  await ownerLogin(page); await openSettings(page);
  expect(await record(page)).toEqual(saved);
  await expect(page.locator('.background-file-name')).toContainText(saved!.name);
});

test('另一标签页清除先完成后，保存阶段晚到的真实解码不能重新写回图片', async ({ page, context }) => {
  await ownerLogin(page); await openSettings(page);
  await upload(page, await image('png'));
  const peer = await context.newPage();
  try {
    await peer.goto('/'); await openSettings(peer);
    await expect(peer.locator('.background-file-name')).toContainText('我的 背景.png');
    await holdFinalSaveDecode(page);
    await page.getByLabel('导入背景图片', { exact: true }).setInputFiles(await image('jpeg', 160, 80));
    await expect.poll(() => page.evaluate(() => typeof (window as any).__lateBackgroundSave.release)).toBe('function');
    await peer.getByRole('button', { name: '清除自定义图片', exact: true }).click();
    await expect(peer.locator('.background-file-name')).toHaveCount(0);
    await expect(page.locator('.background-file-name')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '背景：我的图片', exact: true })).toBeDisabled();
    const late = await releaseFinalSaveDecode(page);
    expect(await record(peer)).toBeNull();
    expect(late.puts).toBe(0); expect(late.closed).toBe(1);
    await page.reload(); await openSettings(page);
    await peer.reload(); await openSettings(peer);
    for (const current of [page, peer]) {
      expect(await record(current)).toBeNull();
      await expect(current.locator('.workspace-background-canvas')).toHaveCount(0);
      await expect(current.getByRole('button', { name: '背景：我的图片', exact: true })).toBeDisabled();
    }
  } finally { await peer.close(); }
});

test('清除等待真实数据库打开时退出，晚到结果不删除原账号的图片', async ({ page }) => {
  await ownerLogin(page); await openSettings(page);
  await upload(page, await image('png'));
  const saved = await record(page);
  const ownerId = await page.evaluate(async () => (await (await fetch('/api/session')).json()).user.id as string);
  await holdClearDatabaseOpen(page);
  await page.getByRole('button', { name: '清除自定义图片', exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof (window as any).__lateBackgroundClear.release)).toBe('function');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  const late = await releaseClearDatabaseOpen(page);
  expect(await record(page, ownerId)).toEqual(saved);
  expect(late).toEqual({ opens: 1, deletes: 0, closed: 1 });
  await expect(page.locator('.workspace-background-canvas')).toHaveCount(0);
  await ownerLogin(page); await openSettings(page);
  expect(await record(page)).toEqual(saved);
  await expect(page.locator('.background-file-name')).toContainText(saved!.name);
});

test('图库删除事务失败时恢复兼容副本，刷新仍能显示原背景并可显式重试清除', async ({ page }) => {
  await ownerLogin(page);await openSettings(page);
  await upload(page,await image('png'));
  const saved=await record(page);
  await page.evaluate(()=>{
    const original=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args:Parameters<IDBObjectStore['put']>){
      if(this.name==='albums')throw new DOMException('合成图库删除故障','QuotaExceededError');
      return original.apply(this,args);
    };
  });
  await page.getByRole('button',{name:'清除自定义图片',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('合成图库删除故障');
  expect(await record(page)).toEqual(saved);
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background','image');
  await page.reload();await openSettings(page);
  await expect(page.locator('.background-file-name')).toContainText(saved!.name);
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background','image');
  expect(await record(page)).toEqual(saved);
  await page.getByRole('button',{name:'清除自定义图片',exact:true}).click();
  await expect(page.locator('.background-file-name')).toHaveCount(0);
  expect(await record(page)).toBeNull();
  await page.reload();await openSettings(page);
  await expect(page.locator('html')).not.toHaveAttribute('data-workspace-background');
  await expect(page.getByRole('button',{name:'背景：我的图片',exact:true})).toBeDisabled();
});

test('窄屏、键盘关闭与主题可读面板；预设刷新保留', async ({ page }, testInfo) => {
  await ownerLogin(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('界面主题', { exact: true }).selectOption('dark');
  const dialog = await openSettings(page);
  await page.getByRole('button', { name: '背景：极光帷幕', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'preset');
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('dialog')))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('mobile-settings-dark.png') });
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.getByRole('button', { name: '外观与背景', exact: true })).toBeFocused();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'preset');
  const bounds = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, view: innerWidth }));
  expect(bounds.scroll).toBeLessThanOrEqual(bounds.view);
  await page.getByLabel('界面主题', { exact: true }).selectOption('light');
  await openSettings(page);
  await page.getByRole('button', { name: '背景：水墨山水', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('mobile-settings-light.png') });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '背景设置', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '外观与背景', exact: true })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('mobile-workspace.png') });
});

test('同账号两标签页替换和清除同步；旧缩略图不能重新选用', async ({ page, context }) => {
  await ownerLogin(page); await openSettings(page);
  await upload(page, await image('png'));
  const peer = await context.newPage();
  try {
    await peer.goto('/'); await openSettings(peer);
    await expect(peer.locator('.background-file-name')).toContainText('我的 背景.png');
    await upload(page, await image('jpeg', 120, 60));
    await expect(peer.locator('.background-file-name')).toContainText('我的 背景.jpg');
    await expect(peer.locator('.background-file-name')).toContainText('120 × 60');
    await page.getByRole('button', { name: '清除自定义图片', exact: true }).click();
    await expect(peer.locator('.background-file-name')).toHaveCount(0);
    await expect(peer.getByRole('button', { name: '背景：我的图片', exact: true })).toBeDisabled();
    await expect(peer.locator('.workspace-background-canvas')).toHaveCount(0);
  } finally { await peer.close(); }
});

test('同页建号邀请可重新打开；离开后晚到的邀请预览不改变登录页', async ({ page }) => {
  await ownerLogin(page);
  const invite = await page.evaluate(async () => {
    const session = await (await fetch('/api/session')).json();
    const response = await fetch('/api/account-invitations', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Relay-CSRF': session.csrf }, body: JSON.stringify({ label: '同页邀请入口验收' }) });
    if (!response.ok) throw Error('Unable to create the test admission');
    return (await response.json()).linkPath;
  });
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible();
  let captured!: () => void, release!: () => void;
  const requested = new Promise<void>(resolve => { captured = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/account-invitations/preview', async route => { const response = await route.fetch(); captured(); await held; await route.fulfill({ response }); });
  await page.goto(invite); await requested;
  await page.goto('/');
  release();
  await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible();
  await expect(page.getByRole('button', { name: '创建账号并加入同舟', exact: true })).toHaveCount(0);
  await page.unroute('**/api/account-invitations/preview');
  await page.goto(invite);
  await expect(page.getByRole('heading', { name: '受邀加入同舟' })).toBeVisible();
  await page.getByRole('button', { name: '已有账号，返回登录', exact: true }).click();
  expect(new URL(page.url()).hash).toBe('');
  await page.goto(invite);
  await expect(page.getByRole('heading', { name: '受邀加入同舟' })).toBeVisible();
});

test('深色背景在浅色主题下仍能读清项目标题，深色主题和窄屏也保持阅读底色', async ({ page }, testInfo) => {
  await ownerLogin(page);
  await page.getByLabel('界面主题', { exact: true }).selectOption('light');
  await openSettings(page);
  await page.getByRole('button', { name: '背景：深空星河', exact: true }).click();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  for (const theme of ['light', 'dark'] as const) {
    await page.getByLabel('界面主题', { exact: true }).selectOption(theme);
    const contrast = await page.locator('.collab-header').evaluate(element => {
      const numbers = (color: string) => color.match(/[\d.]+/g)!.map(Number);
      const luminance = (rgb: number[]) => rgb.slice(0, 3).map(x => x / 255).map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4).reduce((sum, x, i) => sum + x * [.2126, .7152, .0722][i], 0);
      const background = numbers(getComputedStyle(element).backgroundColor), foreground = numbers(getComputedStyle(element.querySelector('h1')!).color);
      const a = luminance(background), b = luminance(foreground);
      return { alpha: background[3] ?? 1, ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) };
    });
    expect(contrast.alpha).toBe(1);
    expect(contrast.ratio).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: testInfo.outputPath(`${theme}-stars-readable.png`) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.collab-header h1')).toBeVisible();
  const bounds = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, view: innerWidth }));
  expect(bounds.scroll).toBeLessThanOrEqual(bounds.view);
});
