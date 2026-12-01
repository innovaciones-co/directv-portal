import { Component, computed, DestroyRef, effect, inject, PLATFORM_ID, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ActivationService, HolderData, activationError, activationPassValid } from './activation.service';
import { COLOMBIA_STATES } from './colombia';
import { formatPhone, onlyDigits } from '../portability/digits';

// Progress, so reloading or leaving the page loses nothing. Per tab (sessionStorage). The PUK is
// never kept: once proved, the backend's pass stands for it.
const DRAFT_KEY = 'dtv.activation';

interface Draft {
  step: number;            // 0 SIM, 1 document, 2 data, 3 activated
  pass: string | null;
  simDigits: string;       // last 4 of the serial, to start a port-in from the success screen
  iccid: string;           // shown (disabled) once validated
  holder: HolderData;
  addressExtra: string;
  identityCheck?: boolean;  // the backend checks the ID card with TransUnion
  verified?: boolean;       // ...and it did: the names came from there
  issueDate?: string;
}

const EMPTY_HOLDER: HolderData = {
  givenName: '', familyName: '', documentType: '', documentId: '', email: '',
  state: '', city: '', line1: '', consent: false,
};

/** Every DIRECTV SIM's serial starts like this; the customer types only the last digits. */
export const ICCID_PREFIX = '8957777200232';
export const SERIAL_SUFFIX_LENGTH = 6;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

type Field = keyof HolderData | 'addressExtra' | 'issueDate';

/**
 * "Activa tu SIM DIRECTV", laid out like LOV's: three steps (SIM, document, data) whose forms stay
 * on the page as they're completed, then a success card with the new number.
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
    { n: 3, label: 'Tus datos' },
  ];
  readonly states = COLOMBIA_STATES;
  readonly documentTypes = [
    { label: 'Cédula de ciudadanía', value: 'ID' as const },
    { label: 'Cédula de extranjería', value: 'foreignID' as const },
  ];

  step = signal(0);
  pass = signal<string | null>(null);
  simDigits = signal('');
  holder = signal<HolderData>({ ...EMPTY_HOLDER });
  addressExtra = signal('');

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

  // Step 2: with a cédula, the backend checks it with TransUnion (number + issue date) and the
  // names come from there; otherwise the holder types them.
  identityCheck = signal(false);
  verified = signal(false);
  issueDate = signal('');
  readonly today = new Date().toISOString().slice(0, 10);
  readonly checksIdentity = computed(() => this.identityCheck() && this.holder().documentType === 'ID');

  // Steps 2 and 3
  documentTouched = signal(false);
  dataTouched = signal(false);

  loading = signal(false);
  error = signal('');

  // Activated: the number, once the platform assigns it.
  number = signal<string | null>(null);
  numberState = signal<'loading' | 'success' | 'slow'>('loading');
  readonly numberLabel = computed(() => (this.number() ? formatPhone(this.number()!) : ''));

  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.restore();
    effect(() => {
      const draft: Draft = {
        step: this.step(), pass: this.pass(), simDigits: this.simDigits(), iccid: this.step() > 0 ? this.iccid() : '',
        holder: this.holder(), addressExtra: this.addressExtra(),
        identityCheck: this.identityCheck(), verified: this.verified(), issueDate: this.issueDate(),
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
      const { pass, identityCheck } = await this.service.validateSim(this.iccid(), this.puk());
      this.pass.set(pass);
      this.identityCheck.set(identityCheck);
      this.simDigits.set(this.iccid().slice(-4));
      this.puk.set('');
      this.goTo(1, 'documento');
    } catch (error) {
      this.error.set(activationError(error));
    } finally {
      this.loading.set(false);
    }
  }

  // ---------- Steps 2 and 3: the holder's data
  set<K extends keyof HolderData>(key: K, value: HolderData[K]): void {
    this.holder.update(holder => ({ ...holder, [key]: value }));
    if (key === 'documentType') this.unverify();
  }

  onDocumentId(field: HTMLInputElement): void {
    this.set('documentId', onlyDigits(field, 12));
    this.unverify();
  }

  onIssueDate(value: string): void {
    this.issueDate.set(value);
    this.error.set('');
    this.unverify();
  }

  /** The document changed after TransUnion checked it: its names no longer apply. */
  private unverify(): void {
    if (!this.verified()) return;
    this.verified.set(false);
    this.holder.update(holder => ({ ...holder, givenName: '', familyName: '' }));
  }

  invalid(key: Field): boolean {
    const h = this.holder();
    const documentField = ['documentType', 'documentId', 'givenName', 'familyName', 'issueDate'].includes(key);
    if (documentField ? !this.documentTouched() : !this.dataTouched()) return false;
    switch (key) {
      case 'givenName': return !this.checksIdentity() && h.givenName.trim().length < 2;
      case 'familyName': return !this.checksIdentity() && h.familyName.trim().length < 2;
      case 'issueDate': return this.checksIdentity() && !(/^\d{4}-\d{2}-\d{2}$/.test(this.issueDate()) && this.issueDate() <= this.today);
      case 'documentType': return !h.documentType;
      case 'documentId': return !/^\d{5,12}$/.test(h.documentId);
      case 'email': return !EMAIL.test(h.email.trim());
      case 'state': return !h.state;
      case 'city': return h.city.trim().length < 2;
      case 'line1': return h.line1.trim().length < 5;
      case 'consent': return !h.consent;
      default: return false;
    }
  }

  async confirmDocument(): Promise<void> {
    this.documentTouched.set(true);
    this.error.set('');
    const fields: Field[] = ['documentType', 'documentId', 'givenName', 'familyName', 'issueDate'];
    if (fields.some(field => this.invalid(field))) return;

    const pass = this.pass();
    if (!activationPassValid(pass)) {
      this.error.set('Tu validación venció. Vuelve a escribir el serial y el PUK de tu SIM.');
      this.goTo(0, 'activacion');
      return;
    }
    if (this.verified()) { this.goTo(2, 'datos'); return; } // already checked, nothing changed

    const asked = this.checksIdentity();
    this.loading.set(true);
    try {
      const h = this.holder();
      const result = await this.service.verifyDocument(pass!, h.documentType, h.documentId, asked ? this.issueDate() : '');
      this.pass.set(result.pass);
      if (result.verified) {
        this.holder.update(holder => ({ ...holder, givenName: result.givenName ?? '', familyName: result.familyName ?? '' }));
        this.verified.set(true);
      } else if (asked) {
        // The backend didn't check it after all: the holder types the names.
        this.identityCheck.set(false);
        this.documentTouched.set(false);
        return;
      }
      this.goTo(2, 'datos');
    } catch (error) {
      this.error.set(activationError(error));
    } finally {
      this.loading.set(false);
    }
  }

  async activate(): Promise<void> {
    this.dataTouched.set(true);
    this.error.set('');
    if ((['email', 'state', 'city', 'line1', 'consent'] as Field[]).some(field => this.invalid(field))) return;

    const pass = this.pass();
    if (!activationPassValid(pass)) {
      this.error.set('Tu validación venció. Vuelve a escribir el serial y el PUK de tu SIM.');
      this.goTo(0, 'activacion');
      return;
    }

    // "Información complementaria" goes with the address, as one line.
    const extra = this.addressExtra().trim();
    const holder = { ...this.holder(), line1: extra ? `${this.holder().line1.trim()}, ${extra}` : this.holder().line1 };

    this.loading.set(true);
    try {
      await this.service.activate(pass!, holder);
      this.step.set(3);
      if (this.browser) window.scrollTo({ top: 0, behavior: 'smooth' });
      this.fetchNumber();
    } catch (error) {
      this.error.set(activationError(error));
    } finally {
      this.loading.set(false);
    }
  }

  /** Goes back to change something: the later steps' data stays. */
  edit(step: number): void {
    if (step === 0) {
      this.pass.set(null);
      this.puk.set('');
      this.simTouched.set(false);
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
    this.identityCheck.set(false);
    this.verified.set(false);
    this.issueDate.set('');
    this.holder.set({ ...EMPTY_HOLDER });
    this.addressExtra.set('');
    this.serialSuffix.set('');
    this.puk.set('');
    this.simTouched.set(false);
    this.documentTouched.set(false);
    this.dataTouched.set(false);
    this.number.set(null);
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
    this.holder.set({ ...EMPTY_HOLDER, ...draft.holder });
    this.addressExtra.set(draft.addressExtra ?? '');
    this.simDigits.set(draft.simDigits ?? '');
    this.identityCheck.set(draft.identityCheck === true);
    this.verified.set(draft.verified === true);
    this.issueDate.set(draft.issueDate ?? '');
    if (draft.step === 3 && draft.pass) {
      // Already activated: show the number again.
      this.pass.set(draft.pass);
      this.step.set(3);
      this.fetchNumber();
    } else if (draft.step >= 1 && activationPassValid(draft.pass)) {
      this.pass.set(draft.pass);
      this.serialSuffix.set((draft.iccid ?? '').slice(-SERIAL_SUFFIX_LENGTH));
      this.step.set(Math.min(draft.step, 2));
    }
  }
}
