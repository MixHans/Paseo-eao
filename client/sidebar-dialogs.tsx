import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import type { Target } from "./sidebar-context";

export function RenameDialog({ rename, renamingModal, finishEdit, close }: {
  rename: Target; renamingModal: boolean; finishEdit: (draft: string) => void; close: () => void;
}) {
  const draft = useRef(rename.title);
  return (
    <Modal open title="重命名工作区" onOpenChange={open => { if (!open && !renamingModal) close(); }}>
      <Modal.Content>
        <SettingsCard>
          <SettingsInput label="新名称" initialValue={rename.title} disabled={renamingModal} onChangeText={text => { draft.current = text; }} />
          <SettingsAction label="保存新名称" actionLabel={renamingModal ? "保存中…" : "确认重命名"}
            disabled={renamingModal} onPress={() => finishEdit(draft.current)} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

export function ArchiveDialog({ archive, archiving, warning, confirmArchive, close }: {
  archive: Target[]; archiving: boolean; warning: string; confirmArchive: () => Promise<void>; close: () => void;
}) {
  return (
    <Modal open title={archive.length > 1 ? "确认归档 " + archive.length + " 个工作区？" : "确认归档工作区？"}
      onOpenChange={open => { if (!open && !archiving) close(); }}>
      <Modal.Content>
        <SettingsCard>
          {archive.map(target => <SettingsRow key={target.reference.key} label={target.label} hint={target.directory} />)}
          {!!warning && <SettingsRow label="以下工作区未确认归档" error={warning} />}
          <SettingsAction label="归档工作区" actionLabel={archiving ? "归档中…" : "确认归档"}
            disabled={archiving} onPress={() => void confirmArchive()} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}
