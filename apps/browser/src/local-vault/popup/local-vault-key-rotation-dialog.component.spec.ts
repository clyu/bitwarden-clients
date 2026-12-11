import { TestBed } from "@angular/core/testing";
import { mock, MockProxy } from "jest-mock-extended";

import { InvalidCurrentPasswordError } from "@bitwarden/angular/auth/password-management/change-password";
import { AccountService } from "@bitwarden/common/auth/abstractions/account.service";
import { I18nService } from "@bitwarden/common/platform/abstractions/i18n.service";
import { mockAccountServiceWith } from "@bitwarden/common/spec";
import { UserId } from "@bitwarden/common/types/guid";
import { DialogRef, ToastService } from "@bitwarden/components";

import { LocalVaultKeyRotationDialogComponent } from "./local-vault-key-rotation-dialog.component";
import {
  LocalVaultUserKeyRotationService,
  UndecryptableItemsError,
} from "./local-vault-user-key-rotation.service";

const USER_ID = "user-id" as UserId;
const MASTER_PASSWORD = "the-master-password";

/**
 * The dialog that asks for the master password before the encryption key is rotated alone, with
 * the services of the app standing in for the real ones.
 */
describe("the dialog that rotates the encryption key alone", () => {
  let userKeyRotationService: MockProxy<LocalVaultUserKeyRotationService>;
  let toastService: MockProxy<ToastService>;
  let dialogRef: MockProxy<DialogRef<boolean>>;

  beforeEach(() => {
    userKeyRotationService = mock<LocalVaultUserKeyRotationService>();
    userKeyRotationService.rotateUserKeyKeepingMasterPassword.mockResolvedValue();
    toastService = mock<ToastService>();
    dialogRef = mock<DialogRef<boolean>>();
    const i18nService = mock<I18nService>();
    // A message is told by its key.
    i18nService.t.mockImplementation((key) => key);

    TestBed.configureTestingModule({
      imports: [LocalVaultKeyRotationDialogComponent],
      providers: [
        { provide: AccountService, useValue: mockAccountServiceWith(USER_ID) },
        { provide: LocalVaultUserKeyRotationService, useValue: userKeyRotationService },
        { provide: ToastService, useValue: toastService },
        { provide: I18nService, useValue: i18nService },
        { provide: DialogRef, useValue: dialogRef },
      ],
    });
  });

  /** Opens the dialog with the master password typed in. */
  function open(masterPassword = MASTER_PASSWORD): LocalVaultKeyRotationDialogComponent {
    const component = TestBed.createComponent(
      LocalVaultKeyRotationDialogComponent,
    ).componentInstance;
    component["form"].controls.masterPassword.setValue(masterPassword);
    return component;
  }

  it("asks for the master password, and says what the rotation does", () => {
    const fixture = TestBed.createComponent(LocalVaultKeyRotationDialogComponent);
    fixture.detectChanges();

    const input = "#local-vault-key-rotation_input_master-password";
    expect(fixture.nativeElement.querySelector(input)).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain("Your master password stays the same.");
  });

  it("rotates the key with the master password, and closes for the page to log out", async () => {
    const component = open();

    await component["submit"]();

    expect(userKeyRotationService.rotateUserKeyKeepingMasterPassword).toHaveBeenCalledWith(
      MASTER_PASSWORD,
      USER_ID,
    );
    expect(toastService.showToast).toHaveBeenCalledWith({
      variant: "success",
      message: "Your encryption key was rotated.",
    });
    expect(dialogRef.close).toHaveBeenCalledWith(true);
  });

  it("rotates nothing without a master password", async () => {
    const component = open("");

    await component["submit"]();

    expect(userKeyRotationService.rotateUserKeyKeepingMasterPassword).not.toHaveBeenCalled();
    expect(dialogRef.close).not.toHaveBeenCalled();
  });

  it("says that a mistyped master password is wrong, and stays open", async () => {
    userKeyRotationService.rotateUserKeyKeepingMasterPassword.mockRejectedValue(
      new InvalidCurrentPasswordError(),
    );
    const component = open();

    await component["submit"]();

    expect(toastService.showToast).toHaveBeenCalledWith({
      variant: "error",
      message: "invalidMasterPassword",
    });
    expect(dialogRef.close).not.toHaveBeenCalled();
  });

  it("says that items that cannot be decrypted keep the key from being rotated", async () => {
    userKeyRotationService.rotateUserKeyKeepingMasterPassword.mockRejectedValue(
      new UndecryptableItemsError(),
    );
    const component = open();

    await component["submit"]();

    expect(toastService.showToast).toHaveBeenCalledWith({
      variant: "error",
      message: "Some items cannot be decrypted. Delete them before you rotate the encryption key.",
    });
    expect(dialogRef.close).not.toHaveBeenCalled();
  });

  it("fails with what the SDK says otherwise, for the form to show it, and stays open", async () => {
    const failure = new Error("API error during key rotation");
    userKeyRotationService.rotateUserKeyKeepingMasterPassword.mockRejectedValue(failure);
    const component = open();

    await expect(component["submit"]()).rejects.toBe(failure);

    expect(toastService.showToast).not.toHaveBeenCalled();
    expect(dialogRef.close).not.toHaveBeenCalled();
  });
});
