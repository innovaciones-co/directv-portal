import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ConfigService } from '../services/config.service';

/** The holder's data the platform keeps for the line. */
export interface HolderData {
  givenName: string;
  familyName: string;
  documentType: 'ID' | 'foreignID' | '';
  documentId: string;
  email: string;
  state: string;
  city: string;
  line1: string;
  consent: boolean;
}

const GENERIC_ERROR = 'No pudimos activar tu SIM en este momento. Intenta de nuevo en unos minutos o comunícate con la línea de atención 01 8000 423 690.';

/** A customer-facing message for a failed call: the backend's own when it wrote one for them. */
export function activationError(error: any): string {
  const body = error?.error;
  const known = ['SIM_NOT_VALID', 'SIM_NOT_FOUND', 'SIM_ALREADY_ACTIVE', 'LINE_LOCKED', 'TOO_MANY_ATTEMPTS',
    'ACTIVATION_PASS_REQUIRED', 'ACTIVATION_PASS_EXPIRED', 'DOCUMENT_NOT_VERIFIED', 'IDENTITY_CHECK_UNAVAILABLE'];
  if (known.includes(body?.code) && typeof body?.message === 'string') return body.message;
  // Field checks (400) also come with a message meant for the customer.
  if (error?.status === 400 && typeof body?.message === 'string') return body.message;
  return GENERIC_ERROR;
}

/** Whether the activation pass is there and still has a few minutes left. */
export function activationPassValid(pass: string | null | undefined): boolean {
  if (!pass) return false;
  try {
    const payload = JSON.parse(atob(pass.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' && payload.exp * 1000 > Date.now() + 2 * 60 * 1000;
  } catch {
    return false;
  }
}

/** The DIRECTV backend's activation calls (/api-dtv/activation/...). */
@Injectable({ providedIn: 'root' })
export class ActivationService {
  private http = inject(HttpClient);
  private api = `${inject(ConfigService).apiBaseUrl}/api-dtv/activation`;

  /**
   * Serial + PUK → the activation pass, and whether the ID card is checked with TransUnion in the
   * next step. Throws when they don't match.
   */
  async validateSim(iccid: string, puk: string): Promise<{ pass: string; identityCheck: boolean }> {
    const response = await firstValueFrom(this.http.post<any>(`${this.api}/validateSim`, { iccid, puk }));
    if (!response?.activationPass) throw { error: { message: GENERIC_ERROR } };
    return { pass: response.activationPass, identityCheck: response.identityCheck === true };
  }

  /**
   * The ID card with TransUnion (number + issue date). verified: the names came from TransUnion;
   * otherwise (foreigner ID, or no check) the holder types them. Either way, a new pass.
   */
  async verifyDocument(activationPass: string, documentType: string, documentId: string, issueDate: string):
    Promise<{ verified: boolean; pass: string; givenName?: string; familyName?: string }> {
    const response = await firstValueFrom(this.http.post<any>(`${this.api}/verifyDocument`, {
      activationPass, documentType, documentId, issueDate,
    }));
    return {
      verified: response?.verified === true,
      pass: response?.activationPass || activationPass,
      givenName: response?.holder?.givenName,
      familyName: response?.holder?.familyName,
    };
  }

  /** Saves the holder's data and activates the SIM. Throws on failure. */
  async activate(activationPass: string, holder: HolderData): Promise<void> {
    const response = await firstValueFrom(this.http.put<any>(`${this.api}/activate`, {
      activationPass,
      holder: {
        givenName: holder.givenName.trim(),
        familyName: holder.familyName.trim(),
        documentType: holder.documentType,
        documentId: holder.documentId,
        email: holder.email.trim(),
        consent: holder.consent,
      },
      address: { state: holder.state, city: holder.city.trim(), line1: holder.line1.trim() },
    }));
    if (response?.responseCode != null && Number(response.responseCode) !== 0) throw response;
  }

  /** The number the line got (10 digits, without 57), or null while it isn't assigned yet. */
  async number(activationPass: string): Promise<string | null> {
    const response = await firstValueFrom(this.http.post<any>(`${this.api}/number`, { activationPass }));
    const msisdn = String(response?.msisdn ?? '').replace(/\D/g, '');
    return msisdn.length >= 10 ? msisdn.slice(-10) : null;
  }
}
