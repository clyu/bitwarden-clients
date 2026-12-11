/**
 * Runs with the `fetch`, `Request` and `Response` of Node, which jsdom does not have.
 * @jest-environment node
 */
import { pbkdf2Sync } from "node:crypto";

import { mock, MockProxy } from "jest-mock-extended";
import { of } from "rxjs";

import { DefaultRegistrationFinishService } from "@bitwarden/angular/auth/registration/registration-finish/default-registration-finish.service";
import { PasswordInputResult } from "@bitwarden/auth/angular";
import { decodeJwtTokenToJson } from "@bitwarden/common/auth/jwt/decode-jwt-token-to-json.utility";
import { IdentityTokenResponse } from "@bitwarden/common/auth/models/response/identity-token.response";
import { DeviceType } from "@bitwarden/common/enums";
import { LogService } from "@bitwarden/common/platform/abstractions/log.service";
import { asUuid, SdkService } from "@bitwarden/common/platform/abstractions/sdk/sdk.service";
import { Rc } from "@bitwarden/common/platform/misc/reference-counting/rc";
import { SyncResponse } from "@bitwarden/common/platform/sync/sync.response";
import { CipherId, UserId } from "@bitwarden/common/types/guid";
import { CipherType } from "@bitwarden/common/vault/enums";
import { CipherData } from "@bitwarden/common/vault/models/data/cipher.data";
import { Cipher } from "@bitwarden/common/vault/models/domain/cipher";
import { CipherResponse } from "@bitwarden/common/vault/models/response/cipher.response";
import { CipherView } from "@bitwarden/common/vault/models/view/cipher.view";
import { DefaultCipherSdkService } from "@bitwarden/common/vault/services/cipher-sdk.service";
// What the form of the app gives the service that registers an account.
// eslint-disable-next-line no-restricted-imports
import { PBKDF2KdfConfig } from "@bitwarden/legacy-crypto";
import {
  Cipher as SdkCipher,
  CreatedAttachment,
  CryptoSyncData,
  EncString,
  InitUserCryptoRequest,
  Kdf,
  ManagedSettingsClient,
  PasswordManagerClient,
  PureCrypto,
  Repository,
  UserId as SdkUserId,
  WasmStateBridge,
} from "@bitwarden/sdk-internal";
import { UserCryptoDialogService, UserKeyRotationService } from "@bitwarden/user-crypto-management";

// Accounts that the SDK can unlock, with their keys: the ones that upstream tests the SDK with.
// eslint-disable-next-line no-restricted-imports
import { accountEncryptedV1 } from "../../../../../libs/importer/src/importers/spec-data/bitwarden-json/account-encrypted-v1.json";
// eslint-disable-next-line no-restricted-imports
import { accountEncryptedV2 } from "../../../../../libs/importer/src/importers/spec-data/bitwarden-json/account-encrypted-v2.json";
import { InMemoryLocalVaultFileSystem } from "../server/in-memory-local-vault-file-system";
import { LocalResponse } from "../server/local-request";
import { LocalServer } from "../server/local-server";
import { localVaultRequest, LocalVaultRequestOptions } from "../server/local-vault-request";

import { utf8Decode, utf8Encode } from "./encoding";
import { installLocalFetch } from "./local-fetch";
import { LOCAL_VAULT_URLS } from "./local-vault-environment";

// The same account twice: with the keys that an account has had so far, which a master password
// unlocks, and with the keys of the encryption that follows them, among them a user key that
// has an ID.
const V1: any = accountEncryptedV1.account;
const V2: any = accountEncryptedV2.account;
const USER_ID: UserId = V1.userId;
const EMAIL: string = V1.email;
const MASTER_PASSWORD: string = V1.method.masterPasswordUnlock.password;

// What the local server knows the master password by, where a test does not need the real one.
const PASSWORD_HASH = "cGFzc3dvcmQtaGFzaA==";

// The installation of the extension, and the file of the vault of the account that it writes,
// which holds the whole vault as long as no other device has written it.
const DEVICE_ID = "device";
const VAULT_FILE = [USER_ID, "devices", DEVICE_ID, "vault.json"];

// What only the client may read. None of it can be part of Base64, so finding it in the vault
// folder means that it was stored as it is.
const NAME = "The name of the item";
const NOTES = "What the item is about";
const USERNAME = "the-user-name";
const PASSWORD = "the-secret-password";

// Something that is encrypted, as far as the SDK and the local server look at it.
const ENCRYPTED =
  "2.aXZpdml2aXZpdml2aXZpdg==|ZGF0YQ==|bWFjbWFjbWFjbWFjbWFjbWFjbWFjbWFjbWFjbWFjbWE=";

/**
 * Keeps what the SDK stores of the vault, in the place of the state of the app.
 */
class InMemoryRepository<T> implements Repository<T> {
  private readonly values = new Map<string, T>();

  async get(id: string): Promise<T | null> {
    return this.values.get(id) ?? null;
  }

  async list(): Promise<T[]> {
    return [...this.values.values()];
  }

  async set(id: string, value: T): Promise<void> {
    this.values.set(id, value);
  }

  async setBulk(values: [string, T][]): Promise<void> {
    values.forEach(([id, value]) => this.values.set(id, value));
  }

  async remove(id: string): Promise<void> {
    this.values.delete(id);
  }

  async removeBulk(keys: string[]): Promise<void> {
    keys.forEach((key) => this.values.delete(key));
  }

  async removeAll(): Promise<void> {
    this.values.clear();
  }
}

/**
 * A local server with an account in it, and the SDK unlocked for that account.
 */
interface LocalVault {
  fileSystem: InMemoryLocalVaultFileSystem;
  server: LocalServer;
  /** What the local server logged: what it has no route for, and what went wrong in it. */
  logged: string[];
  /** The items that the SDK keeps, which the app has in its state. */
  ciphers: InMemoryRepository<SdkCipher>;
  /** What the SDK has the app keep for it, by the name that the SDK asks for it by. */
  state: Map<string, unknown>;
  /** What the local server knows the master password of the account by. */
  passwordHash: string;
  token: string;
  sdk: PasswordManagerClient;
  cipherSdkService: DefaultCipherSdkService;
  stop: () => void;
}

/**
 * Starts a local server and the SDK for the given account.
 *
 * - `withState`: the SDK is given where the app keeps what the SDK asks it to
 *   (`JsWasmStateBridge`), as the app does. Without it, the SDK has what it is unlocked with.
 * - `withMasterPassword`: the local server knows the account by its real master password, and
 *   not by a hash that stands in for it.
 */
async function start(
  account: any,
  options: { withState?: boolean; withMasterPassword?: boolean } = {},
): Promise<LocalVault> {
  const nativeFetch = globalThis.fetch;
  const fileSystem = new InMemoryLocalVaultFileSystem();
  const logged: string[] = [];
  const server = new LocalServer(
    fileSystem,
    DEVICE_ID,
    { name: "chrome", type: DeviceType.ChromeExtension },
    () => new Date(),
    (_, message) => logged.push(message),
  );
  installLocalFetch((request) => server.handle(request));

  let token = "";
  const sdk = new PasswordManagerClient(
    { get_access_token: async () => token },
    {
      apiUrl: `${LOCAL_VAULT_URLS.base}/api`,
      identityUrl: `${LOCAL_VAULT_URLS.base}/identity`,
      userAgent: "local-vault",
    },
    new ManagedSettingsClient(),
  );
  // What the app has the SDK keep in its state (`initializeClientManagedState`).
  const ciphers = new InMemoryRepository<SdkCipher>();
  const repositories = sdk.platform().state();
  repositories.register_client_managed_repositories({
    cipher: ciphers,
    folder: null,
    local_user_data_key_state: new InMemoryRepository(),
    organization: null,
    organization_shared_key: null,
    policy: null,
    send: new InMemoryRepository(),
  });
  const state = new Map<string, unknown>();
  const unlock = account.method.masterPasswordUnlock?.master_password_unlock;
  if (options.withState) {
    // What the app has in its state for an account that is signed in.
    state.set("kdf_config", account.kdfParams);
    if (unlock != null) {
      state.set("masterpassword_unlock_data", unlock);
    }
    sdk.km_state_bridge().register_bridge_impl(stateBridge(state));
  }
  await sdk.crypto().initialize_user_crypto(account as InitUserCryptoRequest);

  let passwordHash = PASSWORD_HASH;
  if (options.withMasterPassword) {
    // The hash that the SDK derives from the master password, with what the account has now.
    const update = await sdk.crypto().make_update_kdf(MASTER_PASSWORD, account.kdfParams);
    passwordHash = update.oldMasterPasswordAuthenticationData.masterPasswordAuthenticationHash;
  }
  token = await registerAndLogIn(server, fileSystem, account, passwordHash);

  const sdkReference = new Rc(sdk);
  const sdkService = mock<SdkService>();
  sdkService.userClient$.mockReturnValue(of(sdkReference));
  return {
    fileSystem,
    server,
    logged,
    ciphers,
    state,
    passwordHash,
    token,
    sdk,
    cipherSdkService: new DefaultCipherSdkService(sdkService, mock<LogService>()),
    stop: () => {
      sdkReference.markForDisposal();
      globalThis.fetch = nativeFetch;
    },
  };
}

/**
 * Keeps what the SDK has the app keep for it, in the place of the state of the app. The SDK
 * asks for each of these things by a name, with `get_`, `set_` or `clear_` before it.
 */
function stateBridge(state: Map<string, unknown>): WasmStateBridge {
  const bridge = new Proxy(
    {},
    {
      get: (_, property) => {
        const [, action, name] = /^(get|set|clear)_(.+)$/.exec(String(property)) ?? [];
        switch (action) {
          case "get":
            return async (): Promise<unknown> => state.get(name) ?? null;
          case "set":
            return async (value: unknown): Promise<void> => {
              state.set(name, value);
            };
          case "clear":
            return async (): Promise<void> => {
              state.delete(name);
            };
          default:
            return undefined;
        }
      },
    },
  );
  return bridge as WasmStateBridge;
}

function request(
  server: LocalServer,
  method: string,
  path: string,
  options: LocalVaultRequestOptions = {},
): Promise<LocalResponse> {
  return server.handle(localVaultRequest(method, path, options));
}

/**
 * Registers the account with the local server, with the keys that the SDK has for it where the
 * local server keeps them, and signs it in.
 */
async function registerAndLogIn(
  server: LocalServer,
  fileSystem: InMemoryLocalVaultFileSystem,
  account: any,
  passwordHash: string,
): Promise<string> {
  const [keys]: any[] = Object.values(account.accountCryptographicState);
  // An account that is not unlocked with a master password here still has one for the server.
  const unlock = account.method.masterPasswordUnlock?.master_password_unlock ?? {
    salt: EMAIL,
    kdf: { pBKDF2: { iterations: 600_000 } },
    masterKeyWrappedUserKey: ENCRYPTED,
  };
  const registered = await request(server, "POST", "accounts/register/finish", {
    json: {
      email: EMAIL,
      userAsymmetricKeys: { publicKey: "publicKey", encryptedPrivateKey: keys.private_key },
      masterPasswordAuthentication: { masterPasswordAuthenticationHash: passwordHash },
      masterPasswordUnlock: {
        salt: unlock.salt,
        kdf: { kdfType: 0, iterations: unlock.kdf.pBKDF2.iterations },
        masterKeyWrappedUserKey: unlock.masterKeyWrappedUserKey,
      },
    },
  });
  expect(registered.code).toBe(200);

  // The local server gives a new account an ID of its own. The SDK encrypts for the account
  // that it knows, so its vault has to be the one of that ID.
  const [registeredId] = await fileSystem.list([]);
  const registeredFile = `${registeredId}/devices/${DEVICE_ID}/vault.json`;
  const vault = JSON.parse(utf8Decode(fileSystem.files.get(registeredFile)!));
  vault.sync.profile.id = USER_ID;
  await fileSystem.delete([registeredId]);
  await fileSystem.write(VAULT_FILE, utf8Encode(JSON.stringify(vault)));

  const login = await logIn(server, passwordHash);
  expect(login.code).toBe(200);
  return JSON.parse(login.body!).access_token;
}

function logIn(server: LocalServer, passwordHash: string): Promise<LocalResponse> {
  return request(server, "POST", "connect/token", {
    form: { grant_type: "password", username: EMAIL, password: passwordHash },
  });
}

function vaultFile(vault: LocalVault): string {
  return utf8Decode(vault.fileSystem.files.get(VAULT_FILE.join("/"))!);
}

/**
 * What the app hands to the SDK of what the local server syncs: how the account is unlocked and
 * the keys of the account (`DefaultSyncService.runCryptoSyncHandler`).
 */
async function syncedCryptoData(vault: LocalVault): Promise<CryptoSyncData> {
  const response = await request(vault.server, "GET", "sync", { token: vault.token });
  const sync = new SyncResponse(JSON.parse(response.body!));
  return {
    userDecryption: sync.userDecryption?.toSdk(),
    accountCryptographicState: sync.profile.accountKeys?.toWrappedAccountCryptographicState(),
  };
}

/**
 * The local server logs what it has no route for, and what goes wrong in it. The SDK must not
 * ask for anything that ends up there.
 */
function expectNothingLogged(vault: LocalVault | undefined): void {
  expect(vault?.logged.splice(0) ?? []).toEqual([]);
}

/**
 * The Bitwarden SDK itself, as it is installed, talking to the local server through `fetch` the
 * way it does in the extension. The SDK makes requests that the code of the extension does not
 * show, puts them together by itself and is strict about what it gets back, so this is what
 * fails when an update of the SDK changes any of that in a way that the local server does not
 * follow.
 *
 * The items and their attachments go through `DefaultCipherSdkService`, which is how the app has
 * the SDK save, change and delete them: upstream removed the feature flags that kept that with
 * `ApiService`, so the SDK makes those requests for everyone.
 */
describe("the Bitwarden SDK on a local vault", () => {
  let vault: LocalVault;

  beforeAll(async () => {
    vault = await start(V1);
  }, 60_000);

  afterEach(() => expectNothingLogged(vault));

  afterAll(() => vault?.stop());

  async function save(): Promise<CipherView> {
    const view = new CipherView();
    view.type = CipherType.Login;
    view.name = NAME;
    view.notes = NOTES;
    view.login.username = USERNAME;
    view.login.password = PASSWORD;
    return (await vault.cipherSdkService.createWithServer(view, USER_ID))!;
  }

  function stored(cipherId: string): any {
    const ciphers: any[] = JSON.parse(vaultFile(vault)).sync.ciphers;
    return ciphers.find((cipher) => cipher.id === cipherId);
  }

  it("reaches the local server through fetch", async () => {
    const config = JSON.parse(await vault.sdk.http_get(`${LOCAL_VAULT_URLS.base}/api/config`));

    expect(config.object).toBe("config");
    expect(config.featureStates).toEqual({});
  });

  it("is told how the master key of an account is derived", async () => {
    const prelogin = await vault.sdk.auth().login().get_password_prelogin(EMAIL);

    expect(prelogin).toEqual({ kdf: { pBKDF2: { iterations: 600_000 } }, salt: EMAIL });
  });

  it("saves an item that only the client can read", async () => {
    const created = await save();

    expect(created.id).toBeTruthy();
    expect(created.name).toBe(NAME);
    expect(created.notes).toBe(NOTES);
    expect(created.login.username).toBe(USERNAME);
    expect(created.login.password).toBe(PASSWORD);
    // What the app takes the item to allow: an item that it cannot edit is only changed in part.
    expect(created.edit).toBe(true);
    expect(created.viewPassword).toBe(true);
    expect(created.permissions).toMatchObject({ delete: true, restore: true });
    // What is in the vault folder is what the SDK encrypted.
    expect(stored(created.id).name).toMatch(/^2\./);
    for (const secret of [NAME, NOTES, USERNAME, PASSWORD]) {
      expect(vaultFile(vault)).not.toContain(secret);
    }
  });

  it("changes an item that it saved", async () => {
    const created = await save();
    created.name = "Another name for the item";
    created.favorite = true;

    const updated = await vault.cipherSdkService.updateWithServer(created, USER_ID);

    expect(updated!.id).toBe(created.id);
    expect(updated!.name).toBe("Another name for the item");
    expect(updated!.login.password).toBe(PASSWORD);
    expect(stored(created.id).favorite).toBe(true);
    expect(vaultFile(vault)).not.toContain("Another name for the item");
  });

  it("refuses to change an item from a revision before the last one", async () => {
    const created = await save();
    created.name = "Another name for the item";
    created.revisionDate = new Date(0);

    const update = vault.cipherSdkService.updateWithServer(created, USER_ID);

    await expect(update).rejects.toThrow("The item you are updating is out of date.");
    expect(vaultFile(vault)).not.toContain("Another name for the item");
  });

  it("changes only the folder and the favorite of an item, as for an item that it cannot edit", async () => {
    const created = await save();
    created.favorite = true;

    const updated = await vault.cipherSdkService.updateUserFieldsWithServer(created, USER_ID);

    expect(updated!.favorite).toBe(true);
    expect(stored(created.id).favorite).toBe(true);
  });

  it("moves items to a folder", async () => {
    const created = await save();
    const folder = await request(vault.server, "POST", "folders", {
      token: vault.token,
      json: { name: ENCRYPTED },
    });
    const folderId: string = JSON.parse(folder.body!).id;

    await vault.cipherSdkService.moveManyWithServer([created.id], folderId, USER_ID);

    expect(stored(created.id).folderId).toBe(folderId);
  });

  it("trashes, restores and deletes an item", async () => {
    const created = await save();

    await vault.cipherSdkService.softDeleteWithServer(created.id, USER_ID);
    expect(stored(created.id).deletedDate).toBeTruthy();

    await vault.cipherSdkService.restoreWithServer(created.id, USER_ID);
    expect(stored(created.id).deletedDate).toBeNull();

    await vault.cipherSdkService.deleteWithServer(created.id, USER_ID);
    expect(stored(created.id)).toBeUndefined();
  });

  it("trashes, restores and deletes items together", async () => {
    const ids = [(await save()).id, (await save()).id];

    await vault.cipherSdkService.softDeleteManyWithServer(ids, USER_ID);
    expect(ids.map((id) => stored(id).deletedDate)).toEqual([
      expect.any(String),
      expect.any(String),
    ]);

    await vault.cipherSdkService.restoreManyWithServer(ids, USER_ID);
    expect(ids.map((id) => stored(id).deletedDate)).toEqual([null, null]);

    await vault.cipherSdkService.deleteManyWithServer(ids, USER_ID);
    expect(ids.map((id) => stored(id))).toEqual([undefined, undefined]);
  });

  /**
   * Has the SDK add an attachment to an item, which the app does when it has the SDK make the
   * requests for attachments: the SDK asks where the content goes, and the app sends it there.
   */
  function attach(cipher: CipherView, size: number): Promise<CreatedAttachment> {
    return vault.cipherSdkService.createAttachment(
      cipher.id as CipherId,
      {
        key: ENCRYPTED as EncString,
        fileName: ENCRYPTED as EncString,
        fileSize: size,
        lastKnownRevisionDate: cipher.revisionDate.toISOString(),
      },
      USER_ID,
    );
  }

  it("adds an attachment to an item, finds its content and deletes it", async () => {
    const created = await save();
    const cipherId = created.id as CipherId;
    const content = new Uint8Array([1, 2, 3, 250]);

    const attachment = await attach(created, content.length);
    expect(attachment.fileUploadType).toBe("Azure");
    expect(stored(cipherId).attachments.map((a: any) => a.id)).toEqual([attachment.attachmentId]);
    const upload = new Request(attachment.uploadUrl, { method: "PUT", body: content });
    expect((await fetch(upload)).status).toBe(201);

    const url = await vault.cipherSdkService.getAttachmentDownloadUrl(
      cipherId,
      attachment.attachmentId,
      USER_ID,
    );
    const download = await fetch(new Request(url, { cache: "no-store" }));
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(content);

    await vault.cipherSdkService.deleteAttachmentWithServer(
      cipherId,
      attachment.attachmentId,
      USER_ID,
    );
    expect(stored(cipherId).attachments).toBeNull();
    expect((await fetch(new Request(url))).status).toBe(404);
  });

  it("is told again where the content of an attachment goes", async () => {
    const created = await save();
    const attachment = await attach(created, 4);

    const url = await vault.cipherSdkService.renewAttachmentUploadUrl(
      created.id as CipherId,
      attachment.attachmentId,
      USER_ID,
    );

    // The addresses of a local vault do not expire.
    expect(url).toBe(attachment.uploadUrl);
  });

  it("gives an old attachment a key of its own, all by itself", async () => {
    const created = await save();
    const cipherId = created.id as CipherId;
    const content = new Uint8Array([1, 2, 3, 250]);
    // An attachment from before attachments had keys: its content is encrypted with the user
    // key, and its name with the key of the item, like the rest of the item.
    const userKey = Buffer.from(await vault.sdk.crypto().get_user_encryption_key(), "base64");
    const itemKey = PureCrypto.unwrap_symmetric_key(
      (await vault.ciphers.get(cipherId))!.key!,
      userKey,
    );
    const old = JSON.parse(
      (
        await request(vault.server, "POST", `ciphers/${cipherId}/attachment/v2`, {
          token: vault.token,
          json: {
            fileName: PureCrypto.symmetric_encrypt_string("old.txt", itemKey),
            key: null,
            fileSize: content.length,
          },
        })
      ).body!,
    );
    const encrypted = PureCrypto.symmetric_encrypt_filedata(content, userKey);
    await fetch(new Request(old.url, { method: "PUT", body: encrypted as BodyInit }));
    // The app has the item with the attachment from a sync, and the SDK has it from the app.
    const synced = new Cipher(new CipherData(new CipherResponse(old.cipherResponse)));
    await vault.ciphers.set(cipherId, synced.toSdkCipher());

    // The SDK downloads the content, encrypts it with a new key, uploads it as another
    // attachment and deletes the old one. Every request of that is its own.
    const upgraded = await vault.cipherSdkService.upgradeAttachment(
      cipherId,
      old.attachmentId,
      USER_ID,
    );

    const [attachment] = upgraded!.attachments;
    expect(upgraded!.attachments).toHaveLength(1);
    expect(attachment.id).not.toBe(old.attachmentId);
    expect(attachment.fileName).toBe("old.txt");
    expect(stored(cipherId).attachments).toMatchObject([
      { id: attachment.id, key: expect.stringMatching(/^2\./) },
    ]);
    expect((await fetch(new Request(old.url))).status).toBe(404);
    // What is stored now is the same content, which the new key of the attachment decrypts.
    const url = await vault.cipherSdkService.getAttachmentDownloadUrl(
      cipherId,
      attachment.id,
      USER_ID,
    );
    const download = new Uint8Array(await (await fetch(new Request(url))).arrayBuffer());
    const decrypted = vault.sdk
      .vault()
      .attachments()
      .decrypt_buffer(
        (await vault.ciphers.get(cipherId))!,
        attachment.toSdkAttachmentView(),
        download,
      );
    expect([...decrypted]).toEqual([...content]);
  });
});

/**
 * What the SDK does with the state that the app keeps for it, where the app registers that
 * state with the SDK. Both of these are requests that the app has the SDK make without a
 * feature flag, when it finds that an account needs them.
 */
describe("the Bitwarden SDK with the state of the app, on a local vault", () => {
  const started: LocalVault[] = [];

  async function startWithState(account: any, withMasterPassword = false): Promise<LocalVault> {
    const vault = await start(account, { withState: true, withMasterPassword });
    started.push(vault);
    return vault;
  }

  afterEach(() => {
    for (const vault of started.splice(0)) {
      vault.stop();
      expectNothingLogged(vault);
    }
  });

  it.each<[string, Kdf, unknown]>([
    [
      "PBKDF2-SHA256 with more iterations",
      { pBKDF2: { iterations: 650_000 } },
      { kdfType: 0, iterations: 650_000, memory: null, parallelism: null },
    ],
    [
      "Argon2id, which the encryption key settings of the extension offer as well",
      { argon2id: { iterations: 2, memory: 16, parallelism: 1 } },
      { kdfType: 1, iterations: 2, memory: 16, parallelism: 1 },
    ],
  ])(
    "changes how the master key of an account is derived, to %s",
    async (_, kdf, stored) => {
      const vault = await startWithState(V1, true);
      const before = JSON.parse(vaultFile(vault)).sync.userDecryption.masterPasswordUnlock;

      await vault.sdk.user_crypto_management().change_kdf(MASTER_PASSWORD, kdf);

      const sync = JSON.parse(vaultFile(vault)).sync;
      const unlock = sync.userDecryption.masterPasswordUnlock;
      expect(unlock.kdf).toEqual(stored);
      expect(unlock.salt).toBe(before.salt);
      // The user key is the same, and encrypted again with the master key that is derived now.
      expect(unlock.masterKeyEncryptedUserKey).toMatch(/^2\./);
      expect(unlock.masterKeyEncryptedUserKey).not.toBe(before.masterKeyEncryptedUserKey);
      expect(sync.profile.key).toBe(unlock.masterKeyEncryptedUserKey);
      // The SDK has the app keep the new settings, which the app unlocks with from now on.
      expect(vault.state.get("kdf_config")).toEqual(kdf);
      expect(vault.state.get("masterpassword_unlock_data")).toMatchObject({
        salt: before.salt,
        kdf,
        masterKeyWrappedUserKey: unlock.masterKeyEncryptedUserKey,
      });
      // The master password is known by another hash than before: the one that the new settings
      // derive, which logs the account in.
      expect((await logIn(vault.server, vault.passwordHash)).code).toBe(400);
      const update = await vault.sdk.crypto().make_update_kdf(MASTER_PASSWORD, kdf);
      const passwordHash = update.masterPasswordAuthenticationData.masterPasswordAuthenticationHash;
      expect((await logIn(vault.server, passwordHash)).code).toBe(200);
      const prelogin = await vault.sdk.auth().login().get_password_prelogin(EMAIL);
      expect(prelogin).toEqual({ kdf, salt: EMAIL });
    },
    60_000,
  );

  it("takes what the local server syncs for the keys of the account", async () => {
    const vault = await startWithState(V1);

    // The SDK may refuse a sync that does not fit the keys that it has.
    await vault.sdk.crypto_sync_handler().on_sync(await syncedCryptoData(vault));

    expect(vault.state.get("account_cryptographic_state")).toEqual(V1.accountCryptographicState);
    expect(vault.state.get("masterpassword_unlock_data")).toEqual(
      V1.method.masterPasswordUnlock.master_password_unlock,
    );
  }, 60_000);

  it("finds the ID of the user key in a sync, which another client had recorded", async () => {
    const vault = await startWithState(V1);
    // What another client of the account did, of which this one knows nothing yet.
    await vault.sdk.user_crypto_management().user_key_id_backfill();
    vault.state.delete("user_key_id");
    expect(await vault.sdk.user_crypto_management().user_key_id_needs_backfill()).toBe(true);

    await vault.sdk.crypto_sync_handler().on_sync(await syncedCryptoData(vault));

    expect(await vault.sdk.user_crypto_management().user_key_id_needs_backfill()).toBe(false);
  }, 60_000);

  it.each([
    ["the keys that an account has had so far", V1],
    ["the keys of the encryption that follows them", V2],
  ])(
    "has the local server record the ID of the user key, with %s",
    async (_, account) => {
      const vault = await startWithState(account);
      expect(await vault.sdk.user_crypto_management().user_key_id_needs_backfill()).toBe(true);

      await vault.sdk.user_crypto_management().user_key_id_backfill();

      // A client finds the ID where it syncs, and the SDK does not ask again.
      const sync = await request(vault.server, "GET", "sync", { token: vault.token });
      const userKeyId: unknown = JSON.parse(sync.body!).userDecryption.userKeyId;
      expect(typeof userKeyId).toBe("string");
      expect(userKeyId).not.toBe("");
      expect(vault.state.has("user_key_id")).toBe(true);
      expect(await vault.sdk.user_crypto_management().user_key_id_needs_backfill()).toBe(false);
    },
    60_000,
  );

  it.each([
    ["the keys that an account has had so far", V1],
    ["the keys of the encryption that follows them", V2],
  ])(
    "saves items with the key that the local server has the ID of, with %s",
    async (_, account) => {
      const vault = await startWithState(account);
      const view = new CipherView();
      view.type = CipherType.Login;
      view.name = NAME;
      await vault.sdk.user_crypto_management().user_key_id_backfill();

      // The SDK says with every item which key it encrypted it with, which is that key.
      const saved = await vault.cipherSdkService.createWithServer(view, USER_ID);
      expect(saved!.name).toBe(NAME);

      // The vault of an account that has another user key: the same item is not taken there.
      const other = JSON.parse(vaultFile(vault));
      other.sync.userDecryption.userKeyId = "00000000000000000000000000000000";
      await vault.fileSystem.write(VAULT_FILE, utf8Encode(JSON.stringify(other)));
      await expect(vault.cipherSdkService.createWithServer(view, USER_ID)).rejects.toMatchObject({
        message: expect.stringContaining("not encrypted with the user key of this account"),
      });
      expect(JSON.parse(vaultFile(vault)).sync.ciphers).toHaveLength(1);
    },
    60_000,
  );
});

/**
 * The hash that a server knows a master password by, as the SDK derives it (`hash_password` with
 * `HashPurpose::ServerAuthorization`): of the master key that the settings derive from the master
 * password and the salt, with one round of PBKDF2-SHA256 that the master password is the salt of.
 */
function serverPasswordHash(salt: string, password: string, kdf: Kdf): string {
  const masterKey = PureCrypto.derive_kdf_material(utf8Encode(password), utf8Encode(salt), kdf);
  return pbkdf2Sync(masterKey, utf8Encode(password), 1, 32, "sha256").toString("base64");
}

/**
 * Registering an account, which the app has the SDK do (`DefaultRegistrationFinishService`): upstream
 * removed the feature flag that kept it with `ApiService`. The SDK makes the keys of the account
 * itself, of encryption version 2, and sends them, which the local server keeps as they are and
 * returns as the Bitwarden server does.
 */
describe("the Bitwarden SDK registering an account on a local vault", () => {
  const nativeFetch = globalThis.fetch;
  const disposed: PasswordManagerClient[] = [];

  afterEach(() => {
    globalThis.fetch = nativeFetch;
    disposed.splice(0).forEach((sdk) => sdk.free());
  });

  function newSdk(token = ""): PasswordManagerClient {
    const sdk = new PasswordManagerClient(
      { get_access_token: async () => token },
      {
        apiUrl: `${LOCAL_VAULT_URLS.base}/api`,
        identityUrl: `${LOCAL_VAULT_URLS.base}/identity`,
        userAgent: "local-vault",
      },
      new ManagedSettingsClient(),
    );
    disposed.push(sdk);
    return sdk;
  }

  it("registers it with keys that the master password unlocks from what the local server returns", async () => {
    const fileSystem = new InMemoryLocalVaultFileSystem();
    const logged: string[] = [];
    const server = new LocalServer(
      fileSystem,
      DEVICE_ID,
      { name: "chrome", type: DeviceType.ChromeExtension },
      () => new Date(),
      (_, message) => logged.push(message),
    );
    installLocalFetch((request) => server.handle(request));
    const sdkService = mock<SdkService>();
    sdkService.client$ = of(newSdk());
    // What the form gives the service. The SDK derives the master key with its own settings.
    const passwordInputResult = {
      newPassword: MASTER_PASSWORD,
      newPasswordHint: "hint",
      kdfConfig: new PBKDF2KdfConfig(600_000),
      salt: EMAIL,
    } as PasswordInputResult;

    await new DefaultRegistrationFinishService(sdkService).finishRegistration(
      EMAIL,
      passwordInputResult,
    );

    // The app then logs in with the master password, with the settings that the local server
    // tells, and unlocks the account with what the local server returns.
    const sdk = newSdk();
    const prelogin = await sdk.auth().login().get_password_prelogin(EMAIL);
    expect(prelogin).toEqual({ kdf: { pBKDF2: { iterations: 600_000 } }, salt: EMAIL });
    const passwordHash = serverPasswordHash(prelogin.salt, MASTER_PASSWORD, prelogin.kdf);
    const login = await logIn(server, passwordHash);
    expect(login.code).toBe(200);
    const response = new IdentityTokenResponse(JSON.parse(login.body!));
    const accountCryptographicState =
      response.accountKeysResponseModel!.toWrappedAccountCryptographicState();
    expect(Object.keys(accountCryptographicState)).toEqual(["V2"]);
    const userId: UserId = decodeJwtTokenToJson(response.accessToken).sub;
    const unlocked = newSdk(response.accessToken);
    await unlocked.crypto().initialize_user_crypto({
      userId: asUuid<SdkUserId>(userId),
      kdfParams: prelogin.kdf,
      email: EMAIL,
      accountCryptographicState,
      method: {
        masterPasswordUnlock: {
          password: MASTER_PASSWORD,
          master_password_unlock: response
            .userDecryptionOptions!.masterPasswordUnlock!.toMasterPasswordUnlockData()
            .toSdk(),
        },
      },
    });
    const profile = JSON.parse(
      (await request(server, "GET", "sync", { token: response.accessToken })).body!,
    ).profile;
    expect(profile.accountKeys).toEqual(JSON.parse(login.body!).AccountKeys);
    expect(profile.masterPasswordHint).toBe("hint");

    // The account saves an item, which only the client can read.
    const sdkReference = new Rc(unlocked);
    const userClient = mock<SdkService>();
    userClient.userClient$.mockReturnValue(of(sdkReference));
    const view = new CipherView();
    view.type = CipherType.Login;
    view.name = NAME;
    const saved = await new DefaultCipherSdkService(
      userClient,
      mock<LogService>(),
    ).createWithServer(view, userId);
    expect(saved!.name).toBe(NAME);
    const files = [...fileSystem.files.values()].map(utf8Decode).join();
    expect(files).not.toContain(NAME);
    expect(files).not.toContain(MASTER_PASSWORD);
    expect(logged).toEqual([]);
  }, 60_000);
});

/**
 * Rotating the user key of an account of encryption version 2, which the app has the SDK do, as
 * the web vault does (`UserKeyRotationService` of `@bitwarden/user-crypto-management`), along with
 * the master password or alone. The SDK syncs, asks what else the key is shared with, and sends the
 * new key, the keys of the account and every item and folder encrypted with it, which the local
 * server takes in place of what it had.
 */
describe("the Bitwarden SDK rotating the user key of an account on a local vault", () => {
  const NEW_MASTER_PASSWORD = "the new master password of the account";
  const FOLDER_NAME = "The name of the folder";
  const nativeFetch = globalThis.fetch;
  const disposed: PasswordManagerClient[] = [];
  let server: LocalServer;
  let logged: string[];

  beforeEach(() => {
    logged = [];
    server = new LocalServer(
      new InMemoryLocalVaultFileSystem(),
      DEVICE_ID,
      { name: "chrome", type: DeviceType.ChromeExtension },
      () => new Date(),
      (_, message) => logged.push(message),
    );
    installLocalFetch((request) => server.handle(request));
  });

  afterEach(() => {
    globalThis.fetch = nativeFetch;
    disposed.splice(0).forEach((sdk) => sdk.free());
  });

  function newSdk(token = ""): PasswordManagerClient {
    const sdk = new PasswordManagerClient(
      { get_access_token: async () => token },
      {
        apiUrl: `${LOCAL_VAULT_URLS.base}/api`,
        identityUrl: `${LOCAL_VAULT_URLS.base}/identity`,
        userAgent: "local-vault",
      },
      new ManagedSettingsClient(),
    );
    disposed.push(sdk);
    return sdk;
  }

  /** Registers an account of encryption version 2 with the SDK, as the extension does. */
  async function register(): Promise<void> {
    const sdkService = mock<SdkService>();
    sdkService.client$ = of(newSdk());
    await new DefaultRegistrationFinishService(sdkService).finishRegistration(EMAIL, {
      newPassword: MASTER_PASSWORD,
      newPasswordHint: "hint",
      kdfConfig: new PBKDF2KdfConfig(600_000),
      salt: EMAIL,
    } as PasswordInputResult);
  }

  /**
   * Logs in to the account with the master password, and unlocks it with what the local server
   * returns, with the state that the app keeps for the SDK.
   */
  async function logInAndUnlock(
    password: string,
  ): Promise<{ sdk: PasswordManagerClient; userId: UserId; token: string }> {
    const prelogin = await newSdk().auth().login().get_password_prelogin(EMAIL);
    const login = await logIn(server, serverPasswordHash(prelogin.salt, password, prelogin.kdf));
    expect(login.code).toBe(200);
    const response = new IdentityTokenResponse(JSON.parse(login.body!));
    const userId: UserId = decodeJwtTokenToJson(response.accessToken).sub;
    const sdk = newSdk(response.accessToken);
    const accountCryptographicState =
      response.accountKeysResponseModel!.toWrappedAccountCryptographicState();
    const unlock = response
      .userDecryptionOptions!.masterPasswordUnlock!.toMasterPasswordUnlockData()
      .toSdk();
    const state = new Map<string, unknown>([
      ["kdf_config", prelogin.kdf],
      ["masterpassword_unlock_data", unlock],
      ["account_cryptographic_state", accountCryptographicState],
    ]);
    sdk.km_state_bridge().register_bridge_impl(stateBridge(state));
    await sdk.crypto().initialize_user_crypto({
      userId: asUuid<SdkUserId>(userId),
      kdfParams: prelogin.kdf,
      email: EMAIL,
      accountCryptographicState,
      method: { masterPasswordUnlock: { password, master_password_unlock: unlock } },
    });
    return { sdk, userId, token: response.accessToken };
  }

  /** Saves an item in a folder, which only the client can read. */
  async function saveItemInFolder(
    sdk: PasswordManagerClient,
    userId: UserId,
    token: string,
  ): Promise<void> {
    const folder = sdk.vault().folders().encrypt({
      id: undefined,
      name: FOLDER_NAME,
      revisionDate: new Date().toISOString(),
    });
    const saved = await request(server, "POST", "folders", { token, json: { name: folder.name } });
    expect(saved.code).toBe(200);
    const userClient = mock<SdkService>();
    userClient.userClient$.mockReturnValue(of(new Rc(sdk)));
    const view = new CipherView();
    view.type = CipherType.Login;
    view.name = NAME;
    view.folderId = JSON.parse(saved.body!).id;
    await new DefaultCipherSdkService(userClient, mock<LogService>()).createWithServer(
      view,
      userId,
    );
  }

  /** The service of upstream that has the SDK rotate the key, for an account with the SDK. */
  function rotationService(sdk: PasswordManagerClient): {
    service: UserKeyRotationService;
    dialogService: MockProxy<UserCryptoDialogService>;
  } {
    const sdkService = mock<SdkService>();
    sdkService.userClient$.mockReturnValue(of(new Rc(sdk)));
    const dialogService = mock<UserCryptoDialogService>();
    dialogService.verifyTrust.mockResolvedValue({
      wasTrustDenied: false,
      trustedOrganizationPublicKeys: [],
      trustedEmergencyAccessUserPublicKeys: [],
    });
    const service = new UserKeyRotationService(sdkService, mock<LogService>(), dialogService);
    return { service, dialogService };
  }

  /** The names of the item and of the folder that the vault has, as the SDK decrypts them. */
  async function decryptedNames(
    sdk: PasswordManagerClient,
    token: string,
  ): Promise<{ item: string; folder: string }> {
    const sync = JSON.parse((await request(server, "GET", "sync", { token })).body!);
    const [cipher] = sync.ciphers.map(
      (cipher: unknown) => new Cipher(new CipherData(new CipherResponse(cipher))),
    );
    const [folder] = sync.folders;
    return {
      item: (await sdk.vault().ciphers().decrypt(cipher.toSdkCipher())).name,
      folder: sdk.vault().folders().decrypt(folder).name,
    };
  }

  it("rotates it along with the master password, which then unlocks the new key", async () => {
    await register();
    const before = await logInAndUnlock(MASTER_PASSWORD);
    await saveItemInFolder(before.sdk, before.userId, before.token);
    const { service, dialogService } = rotationService(before.sdk);

    const rotated = await service.changePasswordAndRotateUserKey(
      MASTER_PASSWORD,
      NEW_MASTER_PASSWORD,
      "new hint",
      before.userId,
    );

    expect(rotated).toBe(true);
    // No organization or emergency access has the key, which the user would have to trust.
    expect(dialogService.verifyTrust).toHaveBeenCalledWith([], []);
    // The token from before is refused, which logs a client that has the key before out.
    expect((await request(server, "GET", "sync", { token: before.token })).code).toBe(401);
    const prelogin = await newSdk().auth().login().get_password_prelogin(EMAIL);
    const oldHash = serverPasswordHash(prelogin.salt, MASTER_PASSWORD, prelogin.kdf);
    expect((await logIn(server, oldHash)).code).toBe(400);
    const after = await logInAndUnlock(NEW_MASTER_PASSWORD);
    expect(await decryptedNames(after.sdk, after.token)).toEqual({
      item: NAME,
      folder: FOLDER_NAME,
    });
    const sync = JSON.parse((await request(server, "GET", "sync", { token: after.token })).body!);
    expect(sync.profile.masterPasswordHint).toBe("new hint");
    expect(logged).toEqual([]);
  }, 60_000);

  it("rotates it alone, keeping the master password, which then unlocks the new key", async () => {
    await register();
    const before = await logInAndUnlock(MASTER_PASSWORD);
    await saveItemInFolder(before.sdk, before.userId, before.token);
    const { service, dialogService } = rotationService(before.sdk);

    const rotated = await service.rotateUserKey(
      { Password: { password: MASTER_PASSWORD } },
      "Skip",
      before.userId,
    );

    expect(rotated).toBe(true);
    expect(dialogService.verifyTrust).toHaveBeenCalledWith([], []);
    expect((await request(server, "GET", "sync", { token: before.token })).code).toBe(401);
    const after = await logInAndUnlock(MASTER_PASSWORD);
    expect(await decryptedNames(after.sdk, after.token)).toEqual({
      item: NAME,
      folder: FOLDER_NAME,
    });
    // The key before decrypts none of it.
    await expect(decryptedNames(before.sdk, after.token)).rejects.toBeDefined();
    const sync = JSON.parse((await request(server, "GET", "sync", { token: after.token })).body!);
    expect(sync.profile.masterPasswordHint).toBe("hint");
    expect(logged).toEqual([]);
  }, 60_000);
});
