// The few extension APIs this extension uses (Chromium, Manifest V3). Firefox offers the
// same calls under chrome.* as well.

declare namespace chrome {
  namespace runtime {
    interface MessageSender {
      tab?: { id?: number };
    }
    const lastError: { message?: string } | undefined;
    const onMessage: {
      addListener(
        callback: (message: never, sender: MessageSender, reply: (response: unknown) => void) => boolean | void,
      ): void;
    };
  }
  namespace storage {
    const local: {
      get(keys: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  }
  namespace permissions {
    interface Permissions {
      origins?: string[];
    }
    function request(permissions: Permissions): Promise<boolean>;
    function contains(permissions: Permissions): Promise<boolean>;
    function remove(permissions: Permissions): Promise<boolean>;
  }
  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
    }
    function query(query: { active: boolean; currentWindow: boolean }): Promise<Tab[]>;
    function sendMessage(tabId: number, message: unknown): Promise<unknown>;
  }
  namespace scripting {
    function executeScript(injection: { target: { tabId: number }; files: string[] }): Promise<unknown>;
  }
  namespace sidePanel {
    function setPanelBehavior(behavior: { openPanelOnActionClick: boolean }): Promise<void>;
  }
}
