import { Component, computed, DestroyRef, effect, inject, PLATFORM_ID, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ActivationService, DocumentData, START_PLANS, activationError, activationPassValid } from './activation.service';
import { formatPhone, onlyDigits } from '../portability/digits';

// Progress, so reloading or leaving the page loses nothing. Per tab (sessionStorage). The PUK is
// never kept: once proved, the backend's pass stands for it. Nothing personal is kept either: the
// holder's data from TransUnion travels sealed inside the pass.
const DRAFT_KEY = 'dtv.activation';

interface Draft {
  step: number;            // 0 SIM, 1 document, 2 plan, 3 activated
  pass: string | null;
  simDigits: string;       // last 4 of the serial, to start a port-in from the success screen
  iccid: string;           // shown (disabled) once validated
  documentType: DocumentData['documentType'];
  planCode: string;
}

const EMPTY_DOCUMENT: DocumentData = { documentType: '', documentId: '', issueDate: '' };

/** Every DIRECTV SIM's serial starts like this; the customer types only the last digits. */
export const ICCID_PREFIX = '8957777200232';
export const SERIAL_SUFFIX_LENGTH = 6;

// With a single plan there's nothing to choose.
const ONLY_PLAN = START_PLANS.length === 1 ? START_PLANS[0].code : '';

type Field = keyof DocumentData | 'plan' | 'consent';

/**
 * "Activa tu SIM DIRECTV", laid out like LOV's: the SIM (serial + PUK), the ID card (checked with
 * TransUnion; nothing personal is typed or shown) and the plan, whose first month has no cost.
 */
@Component({
  selector: 'app-activation',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './activation.component.html',
  styleUrl: './activation.component.scss',
  // The draft is read in the browser only: the server's (empty) first step isn't reused.
  // Styles: src/styles/_activation.scss, under this class.
  host: { ngSkipHydration: 'true', class: 'dtv-activation' },
})
export class ActivationComponent {
  private service = inject(ActivationService);
  private browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly steps = [
    { n: 1, label: 'Tu SIM' },
    { n: 2, label: 'Tu documento' },
    { n: 3, label: 'Tu plan' },
  ];
  readonly documentTypes = [
    { label: 'Cédula de ciudadanía', value: 'ID' as const },
    { label: 'Cédula de extranjería', value: 'foreignID' as const },
  ];
  readonly plans = START_PLANS;
  readonly today = new Date().toISOString().slice(0, 10);

  step = signal(0);
  pass = signal<string | null>(null);
  simDigits = signal('');

  /** 1-based, for the progress tabs. */
  readonly currentStep = computed(() => Math.min(this.step(), 2) + 1);

  // Step 1: serial + PUK
  readonly prefix = ICCID_PREFIX;
  readonly suffixLength = SERIAL_SUFFIX_LENGTH;
  serialSuffix = signal('');
  readonly iccid = computed(() => ICCID_PREFIX + this.serialSuffix());
  puk = signal('');
  simTouched = signal(false);
  readonly iccidOk = computed(() => this.serialSuffix().length === SERIAL_SUFFIX_LENGTH);
  readonly pukOk = computed(() => /^\d{8}$/.test(this.puk()));

  // Step 2: the ID card
  document = signal<DocumentData>({ ...EMPTY_DOCUMENT });
  documentTouched = signal(false);

  // Step 3: the plan
  planCode = signal(ONLY_PLAN);
  consent = signal(false);
  planTouched = signal(false);
  readonly activePlanName = computed(() => this.plans.find(p => p.code === this.planCode())?.name ?? '');

  loading = signal(false);
  error = signal('');

  // Activated: the number, once the platform assigns it.
  number = signal<string | null>(null);
  numberState = signal<'loading' | 'success' | 'slow'>('loading');
  readonly numberLabel = computed(() => (this.number() ? formatPhone(this.number()!) : ''));
  /** The SIM got activated but its plan didn't (support finishes it). */
  planWarning = signal('');

  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.restore();
    effect(() => {
      const draft: Draft = {
        step: this.step(), pass: this.pass(), simDigits: this.simDigits(), iccid: this.step() > 0 ? this.iccid() : '',
        documentType: this.document().documentType, planCode: this.planCode(),
      };
      if (!this.browser) return;
      try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* no storage (private mode) */ }
    });
    inject(DestroyRef).onDestroy(() => this.stopPolling());
  }

  // ---------- Step 1: serial + PUK
  /** A pasted whole serial keeps its last digits (the ones asked for). */
  onSerialSuffix(field: HTMLInputElement): void {
    this.serialSuffix.set(onlyDigits(field, SERIAL_SUFFIX_LENGTH, 'last'));
    this.error.set('');
  }

  onPuk(field: HTMLInputElement): void {
    this.puk.set(onlyDigits(field, 8));
    this.error.set('');
  }

  async validateSim(): Promise<void> {
    this.simTouched.set(true);
    this.error.set('');
    if (!this.iccidOk() || !this.pukOk()) return;

    this.loading.set(true);
    try {
      this.pass.set(await this.service.validateSim(this.iccid(), this.puk()));
      this.simDigits.set(this.iccid().slice(-4));
      this.puk.set('');
      this.goTo(1, 'documento');
    } catch (error) {
      this.error.set(activationError(error));
    } finally {
      this.loading.set(false);
    }
  }

  // ---------- Step 2: the ID card, checked with TransUnion
  setDocument<K extends keyof DocumentData>(key: K, value: DocumentData[K]): void {
    this.document.update(document => ({ ...document, [key]: value }));
    this.error.set('');
  }

  onDocumentId(field: HTMLInputElement): void {
    this.setDocument('documentId', onlyDigits(field, 12));
  }

  invalid(key: Field): boolean {
    const d = this.document();
    if (['documentType', 'documentId', 'issueDate'].includes(key) ? !this.documentTouched() : !this.planTouched()) return false;
    switch (key) {
      case 'documentType': return !d.documentType;
      case 'documentId': return !/^\d{5,12}$/.test(d.documentId);
      case 'issueDate': return !(/^\d{4}-\d{2}-\d{2}$/.test(d.issueDate) && d.issueDate <= this.today);
      case 'plan': return !this.planCode();
      case 'consent': return !this.consent();
      default: return false;
    }
  }

  async confirmDocument(): Promise<void> {
    this.documentTouched.set(true);
    this.error.set('');
    if ((['documentType', 'documentId', 'issueDate'] as Field[]).some(field => this.invalid(field))) return;
    if (!this.passOk()) return;

    this.loading.set(true);
    try {
      this.pass.set(await this.service.verifyDocument(this.pass()!, this.document()));
      this.goTo(2, 'plan');
    } catch (error) {
      this.error.set(activationError(error));
    } finally {
      this.loading.set(false);
    }
  }

  // ---------- Step 3: the plan, then activation
  choosePlan(code: string): void {
    this.planCode.set(code);
    this.error.set('');
  }

  async activate(): Promise<void> {
    this.planTouched.set(true);
    this.error.set('');
    if (this.invalid('plan') || this.invalid('consent')) return;
    if (!this.passOk()) return;

    this.loading.set(true);
    try {
      await this.service.activate(this.pass()!, this.planCode());
      this.activated('');
    } catch (error: any) {
      if (error?.error?.code === 'PLAN_NOT_ACTIVATED') this.activated(activationError(error));
      else this.error.set(activationError(error));
    } finally {
      this.loading.set(false);
    }
  }

  private activated(planWarning: string): void {
    this.planWarning.set(planWarning);
    this.step.set(3);
    if (this.browser) window.scrollTo({ top: 0, behavior: 'smooth' });
    this.fetchNumber();
  }

  /** The pass has to be valid for the next call; if it ran out, back to the SIM step. */
  private passOk(): boolean {
    if (activationPassValid(this.pass())) return true;
    this.error.set('Tu validación venció. Vuelve a escribir el serial y el PUK de tu SIM.');
    this.edit(0);
    return false;
  }

  /** Goes back to change something. The document is checked again (its pass is replaced). */
  edit(step: number): void {
    if (step === 0) {
      this.pass.set(null);
      this.puk.set('');
      this.simTouched.set(false);
    }
    if (step <= 1) {
      this.document.update(document => ({ ...document, issueDate: '' }));
      this.documentTouched.set(false);
    }
    this.error.set('');
    this.goTo(step, step === 0 ? 'activacion' : 'documento');
  }

  // ---------- Activated: the number (it can take a moment to be assigned)
  private async fetchNumber(attempt = 0): Promise<void> {
    const pass = this.pass();
    if (!this.browser || !pass) return;
    this.numberState.set('loading');
    try {
      const number = await this.service.number(pass);
      if (number) {
        this.number.set(number);
        this.numberState.set('success');
        return;
      }
    } catch { /* try again below */ }
    if (attempt < 20) {
      this.pollTimer = setTimeout(() => this.fetchNumber(attempt + 1), 3000);
    } else {
      this.numberState.set('slow');
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /** For "Inicia una portabilidad": the port-in starts with this line's number and serial digits. */
  readonly portabilityStart = computed(() => ({ directvNumber: this.number() ?? undefined, simDigits: this.simDigits() }));

  activateAnother(): void {
    this.stopPolling();
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* no storage */ }
    this.pass.set(null);
    this.simDigits.set('');
    this.document.set({ ...EMPTY_DOCUMENT });
    this.serialSuffix.set('');
    this.puk.set('');
    this.planCode.set(ONLY_PLAN);
    this.consent.set(false);
    this.simTouched.set(false);
    this.documentTouched.set(false);
    this.planTouched.set(false);
    this.number.set(null);
    this.planWarning.set('');
    this.error.set('');
    this.goTo(0, 'activacion');
  }

  private goTo(step: number, anchor: string): void {
    this.step.set(step);
    if (!this.browser) return;
    // After the new form is on the page.
    setTimeout(() => document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  private restore(): void {
    if (!this.browser) return;
    let draft: Draft | null = null;
    try { draft = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? 'null'); } catch { return; }
    if (!draft) return;
    this.simDigits.set(draft.simDigits ?? '');
    if (this.plans.some(p => p.code === draft!.planCode)) this.planCode.set(draft.planCode);
    this.document.set({ ...EMPTY_DOCUMENT, documentType: draft.documentType ?? '' });
    if (draft.step === 3 && draft.pass) {
      // Already activated: show the number again.
      this.pass.set(draft.pass);
      this.step.set(3);
      this.fetchNumber();
    } else if (draft.step >= 1 && activationPassValid(draft.pass)) {
      // The document isn't kept: after a reload it's checked again.
      this.pass.set(draft.pass);
      this.serialSuffix.set((draft.iccid ?? '').slice(-SERIAL_SUFFIX_LENGTH));
      this.step.set(1);
    }
  }
}
