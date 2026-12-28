/** 设置页浮层包括「关于」面板和清除缓存确认。 */
import { Sheet } from '../../ui/sheet.tsx'
import { ConfirmDialog } from '../../components/dialog.tsx'
import { AboutVersion } from './about-version.tsx'
import { clearAppCaches } from './settings-shared.tsx'

export interface SettingsOverlaysProps {
  sheet: 'about' | null
  setSheet: (sheet: 'about' | null) => void
  hostVersion: string | undefined
  confirmClear: boolean
  setConfirmClear: (value: boolean) => void
}

export function SettingsOverlays({
  sheet, setSheet, hostVersion,
  confirmClear, setConfirmClear,
}: SettingsOverlaysProps) {
  return (
    <>
      {sheet === 'about' && (
        <Sheet title="关于" onClose={() => { setSheet(null) }}>
          <AboutVersion hostVersion={hostVersion} />
        </Sheet>
      )}
      {confirmClear && (
        <ConfirmDialog
          title="清除缓存"
          body="将删除本机的离线壳缓存（PWA CacheStorage）并重新注册。偏好与配对状态不受影响。"
          confirmLabel="清除"
          tone="danger"
          onCancel={() => { setConfirmClear(false) }}
          onConfirm={() => { setConfirmClear(false); void clearAppCaches() }}
        />
      )}
    </>
  )
}
