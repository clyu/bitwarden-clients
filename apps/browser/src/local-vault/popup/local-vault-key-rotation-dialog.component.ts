import { ChangeDetectionStrategy, Component, inject } from "@angular/core";
import { FormBuilder, ReactiveFormsModule, Validators } from "@angular/forms";
import { firstValueFrom } from "rxjs";

import { InvalidCurrentPasswordError } from "@bitwarden/angular/auth/password-management/change-password";
import { AccountService } from "@bitwarden/common/auth/abstractions/account.service";
import { getUserId } from "@bitwarden/common/auth/services/account.service";
import { I18nService } from "@bitwarden/common/platform/abstractions/i18n.service";
import {
  AsyncActionsModule,
  AutofocusDirective,
  ButtonModule,
  CalloutModule,
  DialogModule,
  DialogRef,
  DialogService,
  FormFieldModule,
  IconButtonModule,
  ToastService,
  TypographyModule,
} from "@bitwarden/components";

import {
  LocalVaultUserKeyRotationService,
  UndecryptableItemsError,
} from "./local-vault-user-key-rotation.service";

/**
 * Asks for the master password, and rotates the user key of the account with it, keeping the
 * master password (`LocalVaultUserKeyRotationService`). It closes with `true` once the key is
 * rotated, for the page that opened it to log out, as the extension still has the key before.
 *
 * It is the dialog of the web vault that does the same (`KeyRotationDialogComponent`), whose texts
 * the extension does not have: these are in English, as the other texts of the local vault.
 */
@Component({
  selector: "local-vault-key-rotation-dialog",
  templateUrl: "local-vault-key-rotation-dialog.component.html",
  imports: [
    AsyncActionsModule,
    AutofocusDirective,
    ButtonModule,
    CalloutModule,
    DialogModule,
    FormFieldModule,
    IconButtonModule,
    ReactiveFormsModule,
    TypographyModule,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LocalVaultKeyRotationDialogComponent {
  private readonly dialogRef = inject(DialogRef<boolean>);
  private readonly accountService = inject(AccountService);
  private readonly userKeyRotationService = inject(LocalVaultUserKeyRotationService);
  private readonly toastService = inject(ToastService);
  private readonly i18nService = inject(I18nService);
  private readonly formBuilder = inject(FormBuilder);

  protected readonly form = this.formBuilder.nonNullable.group({
    masterPassword: ["", [Validators.required]],
  });

  static open(dialogService: DialogService) {
    return dialogService.open<boolean>(LocalVaultKeyRotationDialogComponent);
  }

  protected readonly submit = async () => {
    if (this.form.invalid) {
      return;
    }
    const masterPassword = this.form.controls.masterPassword.value;
    const userId = await firstValueFrom(getUserId(this.accountService.activeAccount$));
    try {
      await this.userKeyRotationService.rotateUserKeyKeepingMasterPassword(masterPassword, userId);
    } catch (error) {
      if (error instanceof InvalidCurrentPasswordError) {
        this.toastService.showToast({
          variant: "error",
          message: this.i18nService.t("invalidMasterPassword"),
        });
        return;
      }
      if (error instanceof UndecryptableItemsError) {
        this.toastService.showToast({
          variant: "error",
          message:
            "Some items cannot be decrypted. Delete them before you rotate the encryption key.",
        });
        return;
      }
      // What the SDK says, which `bitSubmit` shows, as the dialog of the web vault does.
      throw error;
    }
    this.toastService.showToast({
      variant: "success",
      message: "Your encryption key was rotated.",
    });
    await this.dialogRef.close(true);
  };
}
