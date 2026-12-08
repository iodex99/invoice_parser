/**
 * The phone capture page. Photograph the pages of one invoice, see straight away whether each photo is good
 * enough, retake if not, send the invoice, and go on to the next one.
 *
 * Everything is built with DOM calls (no innerHTML), and nothing is loaded from anywhere but the firm's server.
 */
import { CaptureClient, CaptureFailure, type Problem, type SessionState } from './client';
import { keyFromFragment } from './envelope';
import { preparePhoto } from './photo';
import {
  type BulkResult,
  bulkProgress,
  bulkSummary,
  choiceText,
  fitPages,
  pageLabel,
  sendLabel,
  summarise,
  takeLabel,
  timeLeft,
} from './text';

interface LocalPage {
  serverId: string | null;
  previewUrl: string | null;
  busy: boolean;
  problems: Problem[];
  error: string | null;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

let client: CaptureClient;
let pages: LocalPage[] = [];
let sent = 0;
let maxPages = 10;
let maxInvoices = 50;
let chosen: File[] = []; // several photos picked at once, waiting for "pages or separate invoices?"
let bulkRunning = false;
let secondsLeft: number | null = null;
let replaceIndex: number | null = null;
let toastTimer: number | undefined;

function show(view: 'loading' | 'error' | 'ended' | 'capture'): void {
  for (const v of ['loading', 'error', 'ended', 'capture']) $(`view-${v}`).hidden = v !== view;
  $('timer').hidden = view !== 'capture';
}

function fail(title: string, text: string): void {
  $('error-title').textContent = title;
  $('error-text').textContent = text;
  show('error');
}

function toast(text: string): void {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.hidden = true;
  }, 4000);
}

function applyState(st: SessionState): void {
  sent = st.invoices_sent;
  maxPages = st.max_pages;
  maxInvoices = st.max_invoices;
  secondsLeft = st.seconds_left;
  if (st.status !== 'open') {
    $('ended-text').textContent =
      st.status === 'closed'
        ? 'This code was closed. The invoices already sent are on the computer.'
        : 'This code has expired. The invoices already sent are on the computer. Make a new code to send more.';
    show('ended');
  }
}

const capturing = (): boolean => !$('view-capture').hidden;

function isFatal(e: unknown): boolean {
  return (
    e instanceof CaptureFailure &&
    (['ended', 'not_found', 'other_phone', 'read_only'].includes(e.code) || e.status === 410)
  );
}

function setStatus(text: string): void {
  const el = $('bulk-status');
  el.textContent = text;
  el.hidden = text === '';
}

function handle(e: unknown): void {
  if (e instanceof CaptureFailure) {
    if (isFatal(e)) {
      fail('This QR code cannot be used', e.message);
      return;
    }
    toast(e.message);
    return;
  }
  toast(e instanceof Error ? e.message : 'Something went wrong.');
}

function badge(p: LocalPage): HTMLElement {
  const b = document.createElement('span');
  const s = summarise(p);
  b.className = `badge ${s.tone}`;
  b.textContent = s.label;
  return b;
}

function render(): void {
  $('invoice-title').textContent = `Invoice ${sent + 1}`;
  $('sent-count').textContent = `${sent} sent`;
  const list = $('pages');
  list.replaceChildren();
  pages.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = 'page';
    const img = document.createElement('img');
    img.className = 'thumb';
    img.alt = pageLabel(i);
    if (p.previewUrl) img.src = p.previewUrl;
    const body = document.createElement('div');
    const head = document.createElement('div');
    head.className = 'page-head';
    head.append(pageLabel(i), badge(p));
    body.append(head);
    const notes = [...p.problems.map((x) => x.message ?? ''), ...(p.error ? [p.error] : [])].filter(Boolean);
    if (notes.length) {
      const ul = document.createElement('ul');
      for (const n of notes) {
        const item = document.createElement('li');
        item.textContent = n;
        ul.append(item);
      }
      body.append(ul);
    }
    if (!p.busy) {
      const actions = document.createElement('div');
      actions.className = 'actions';
      const retake = document.createElement('button');
      retake.type = 'button';
      retake.className = 'btn mini';
      retake.textContent = 'Retake';
      retake.addEventListener('click', () => {
        replaceIndex = i;
        $<HTMLInputElement>('take').click(); // must happen inside the tap, before any await
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn mini ghost';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => void removePage(i));
      actions.append(retake, remove);
      body.append(actions);
    }
    li.append(img, body);
    list.append(li);
  });
  const busy = pages.some((p) => p.busy) || bulkRunning;
  const ready = pages.filter((p) => p.serverId !== null);
  const full = pages.length >= maxPages;
  $('take-text').textContent = full ? `At most ${maxPages} pages` : takeLabel(pages.length);
  $('take-label').classList.toggle('disabled', full || bulkRunning);
  $<HTMLInputElement>('take').disabled = full || bulkRunning;
  $('pick-label').classList.toggle('disabled', bulkRunning);
  $<HTMLInputElement>('pick').disabled = bulkRunning;
  $<HTMLButtonElement>('end').disabled = bulkRunning;
  const send = $<HTMLButtonElement>('send');
  send.disabled = busy || ready.length === 0 || ready.length !== pages.length;
  send.textContent = sendLabel(ready.length);
  $('invoice-hint').textContent = pages.length
    ? 'Add the next page, or send the invoice when every page is in.'
    : 'Photograph each page of one invoice, in order.';
}

function tick(): void {
  if (secondsLeft === null) return;
  secondsLeft = Math.max(0, secondsLeft - 1);
  const t = $('timer');
  t.textContent = timeLeft(secondsLeft);
  t.classList.toggle('low', secondsLeft < 60);
  if (secondsLeft === 0 && !$('view-capture').hidden) {
    $('ended-text').textContent = 'This code has expired. Make a new one on the computer to send more.';
    show('ended');
  }
}

interface PageReply {
  page_id: string;
  ok: boolean;
  problems: Problem[];
  state: SessionState;
}

const newSlot = (): LocalPage => ({ serverId: null, previewUrl: null, busy: true, problems: [], error: null });

async function addPhoto(file: File): Promise<void> {
  const target = replaceIndex;
  replaceIndex = null;
  const slot = newSlot();
  const old = target !== null ? pages[target] : undefined;
  if (target !== null && old) pages[target] = slot;
  else pages.push(slot);
  render();
  await fillSlot(slot, file, old);
}

/** Several photos chosen at once as the pages of the invoice being put together, in the order chosen. */
async function addPages(files: File[]): Promise<void> {
  const { take, dropped } = fitPages(files.length, pages.length, maxPages);
  if (dropped)
    setStatus(
      `An invoice can have at most ${maxPages} pages. The last ${dropped} photo${dropped === 1 ? ' was' : 's were'} left out.`,
    );
  const slots = files.slice(0, take).map(newSlot);
  pages.push(...slots);
  render();
  for (const [i, slot] of slots.entries()) {
    const file = files[i];
    if (!file || !capturing()) break; // the code ended: nothing more can be sent
    await fillSlot(slot, file);
  }
}

interface FinishReply {
  invoice: number;
  state: SessionState;
}

/**
 * Several photos chosen at once, each its own invoice: sent one after another, each straight away. The invoice
 * being put together on screen, if any, is left as it is.
 */
async function sendEachAsInvoice(files: File[]): Promise<void> {
  const todo = files.slice(0, Math.max(0, maxInvoices - sent));
  const r: BulkResult = { sent: 0, failed: 0, notTried: files.length - todo.length, hardToRead: 0 };
  bulkRunning = true;
  render();
  for (const [i, file] of todo.entries()) {
    if (!capturing()) break;
    setStatus(bulkProgress(i + 1, todo.length));
    let pageId: string | null = null;
    try {
      const photo = await preparePhoto(file);
      URL.revokeObjectURL(photo.previewUrl);
      const page = await client.op<PageReply>({ action: 'page' }, photo.bytes);
      pageId = page.page_id;
      const done = await client.op<FinishReply>({ action: 'finish', page_ids: [page.page_id] });
      pageId = null;
      applyState(done.state);
      r.sent += 1;
      if (page.problems.some((p) => p.severity === 'retake')) r.hardToRead += 1;
    } catch (e) {
      if (pageId) await client.op({ action: 'delete', page_id: pageId }).catch(() => undefined);
      if (isFatal(e)) {
        handle(e);
        break;
      }
      if (e instanceof CaptureFailure && e.code === 'session_full') {
        r.notTried += todo.length - i;
        break;
      }
      if (e instanceof CaptureFailure && e.code === 'offline') {
        r.failed += todo.length - i;
        break;
      }
      r.failed += 1;
    }
  }
  bulkRunning = false;
  render();
  setStatus(capturing() ? bulkSummary(r) : '');
}

function askAboutChosen(files: File[]): void {
  chosen = files;
  $('choice-text').textContent = choiceText(files.length);
  $('as-pages').textContent =
    pages.length === 0 ? `Pages of one invoice (${files.length} pages)` : `More pages of invoice ${sent + 1}`;
  $('as-invoices').textContent = `${files.length} separate invoices, one photo each`;
  $('choice').hidden = false;
}

function answerChosen(answer: 'pages' | 'invoices' | 'cancel'): void {
  const files = chosen;
  chosen = [];
  $('choice').hidden = true;
  if (answer === 'pages') void addPages(files);
  else if (answer === 'invoices' && pages.length >= maxPages)
    // the server holds at most maxPages photos at a time, and the invoice on screen already fills that
    setStatus('Send the invoice on screen first, then choose these photos again.');
  else if (answer === 'invoices') void sendEachAsInvoice(files);
}

async function fillSlot(slot: LocalPage, file: File, old?: LocalPage): Promise<void> {
  try {
    const photo = await preparePhoto(file);
    slot.previewUrl = photo.previewUrl;
    render();
    const reply = await client.op<PageReply>({ action: 'page' }, photo.bytes);
    slot.serverId = reply.page_id;
    slot.problems = reply.problems;
    applyState(reply.state);
    if (old?.serverId) await client.op({ action: 'delete', page_id: old.serverId }).catch(() => undefined);
    if (old?.previewUrl) URL.revokeObjectURL(old.previewUrl);
  } catch (e) {
    slot.error = e instanceof Error ? e.message : 'The photo was not sent.';
    handle(e);
  } finally {
    slot.busy = false;
    render();
  }
}

async function removePage(i: number): Promise<void> {
  const p = pages[i];
  if (!p) return;
  p.busy = true;
  render();
  try {
    if (p.serverId) await client.op({ action: 'delete', page_id: p.serverId });
    if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
    pages = pages.filter((x) => x !== p);
  } catch (e) {
    p.busy = false;
    handle(e);
  }
  render();
}

async function sendInvoice(): Promise<void> {
  const ids = pages.map((p) => p.serverId).filter((x): x is string => x !== null);
  $<HTMLButtonElement>('send').disabled = true;
  try {
    const reply = await client.op<{ invoice: number; state: SessionState }>({ action: 'finish', page_ids: ids });
    for (const p of pages) if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
    pages = [];
    applyState(reply.state);
    toast(`Invoice ${reply.invoice} sent. Photograph the next one.`);
  } catch (e) {
    handle(e);
  }
  render();
}

async function endSession(): Promise<void> {
  if (pages.length && !window.confirm('The photos of this invoice have not been sent and will be discarded. Finish?'))
    return;
  try {
    await client.op({ action: 'end' });
    $('ended-text').textContent = `${sent} invoice${sent === 1 ? '' : 's'} sent. You can close this page.`;
    show('ended');
  } catch (e) {
    handle(e);
  }
}

function onFile(input: HTMLInputElement): void {
  const files = Array.from(input.files ?? []);
  input.value = ''; // the same file can be chosen again
  setStatus('');
  const first = files[0];
  if (files.length > 1 && replaceIndex === null) askAboutChosen(files);
  else if (first) void addPhoto(first);
  else replaceIndex = null;
}

async function start(): Promise<void> {
  const m = /^\/c\/([A-Za-z0-9_-]{43})$/.exec(window.location.pathname);
  const key = keyFromFragment(window.location.hash);
  if (!m || m[1] === undefined || !key) {
    fail('This address is incomplete', 'Scan the QR code on the computer again with the phone camera.');
    return;
  }
  client = new CaptureClient(m[1], key);
  try {
    const st = await client.state();
    applyState(st);
    if (st.status !== 'open') return;
    pages = st.pending.map((p) => ({ serverId: p.id, previewUrl: null, busy: false, problems: p.problems, error: null }));
    show('capture');
    render();
    tick();
    window.setInterval(tick, 1000);
  } catch (e) {
    if (e instanceof CaptureFailure && e.code === 'offline') fail('Cannot reach the office server', e.message);
    else if (e instanceof CaptureFailure) fail('This QR code cannot be used', e.message);
    else fail('Something went wrong', 'Scan the QR code again.');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  $<HTMLInputElement>('take').addEventListener('change', (e) => onFile(e.target as HTMLInputElement));
  $<HTMLInputElement>('pick').addEventListener('change', (e) => onFile(e.target as HTMLInputElement));
  $('as-pages').addEventListener('click', () => answerChosen('pages'));
  $('as-invoices').addEventListener('click', () => answerChosen('invoices'));
  $('choice-cancel').addEventListener('click', () => answerChosen('cancel'));
  $('send').addEventListener('click', () => void sendInvoice());
  $('end').addEventListener('click', () => void endSession());
  void start();
});
