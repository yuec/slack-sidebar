import { X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { readConfigValueByKey } from '@/lib/utils';
import type { CapabilitiesCatalog, ConfigSchemaField, SafeConfig } from '@/types';

interface CapabilitiesSheetProps {
  open: boolean;
  config: SafeConfig | null;
  configSchema: ConfigSchemaField[];
  capabilitiesCatalog: CapabilitiesCatalog | null;
  onClose: () => void;
  onGoToSettings: () => void;
}

export function CapabilitiesSheet({
  open,
  config,
  configSchema,
  capabilitiesCatalog,
  onClose,
  onGoToSettings,
}: CapabilitiesSheetProps) {
  if (!open) return null;

  const tools = capabilitiesCatalog?.tools || [];
  const resources = capabilitiesCatalog?.resources || [];
  const sidecarFeatures = capabilitiesCatalog?.sidecarFeatures || [];

  return (
    <section
      id="capabilities-pane"
      className="absolute inset-y-0 right-0 z-40 flex w-full flex-col border-l border-border bg-background shadow-2xl sm:w-[440px]"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <span className="text-[13px] font-semibold">能力与配置总览</span>
        <div className="flex items-center gap-1.5">
          <Button id="btn-caps-to-settings" variant="outline" size="xs" onClick={onGoToSettings}>
            去配置
          </Button>
          <Button
            id="btn-caps-close"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            title="关闭"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div id="capabilities-body" className="flex-1 overflow-y-auto p-3">
        <Tabs defaultValue="config" className="w-full">
          <TabsList className="w-full">
            <TabsTrigger value="config">{`配置项 (${configSchema.length})`}</TabsTrigger>
            <TabsTrigger value="tools">{`MCP 工具 (${tools.length})`}</TabsTrigger>
            <TabsTrigger value="resources">{`资源 & Sidecar (${resources.length})`}</TabsTrigger>
          </TabsList>

          <TabsContent value="config" className="space-y-2">
            {configSchema.map((field) => {
              const permLabel = field.secret
                ? '敏感凭证(仅UI/文件)'
                : field.editableByModel === false
                  ? '只读状态'
                  : '模型可读写';
              return (
                <Card key={field.key}>
                  <CardContent className="space-y-1 pt-2.5 pb-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <code className="font-mono text-[11px] font-semibold text-foreground">
                        {field.key}
                      </code>
                      <Badge variant="secondary" className="max-w-[170px] truncate">
                        {readConfigValueByKey(config, field.key) || '(空)'}
                      </Badge>
                    </div>
                    {field.description ? (
                      <p className="text-[11px] text-muted-foreground">{field.description}</p>
                    ) : null}
                    <p className="text-[10px] text-muted-foreground">
                      {`Env: ${field.env || '-'} / ${permLabel}`}
                    </p>
                  </CardContent>
                </Card>
              );
            })}
          </TabsContent>

          <TabsContent value="tools" className="space-y-2">
            {tools.map((t) => (
              <Card key={t.name}>
                <CardContent className="space-y-1 pt-2.5 pb-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <code className="font-mono text-[11px] font-semibold text-primary">
                      {t.name}
                    </code>
                    <span className="text-[11px] font-medium text-foreground">{t.title}</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">{t.description}</p>
                </CardContent>
              </Card>
            ))}
          </TabsContent>

          <TabsContent value="resources" className="space-y-2">
            {resources.map((r) => (
              <Card key={r.uri}>
                <CardContent className="space-y-1 pt-2.5 pb-2.5">
                  <div className="font-mono text-[11px] font-semibold text-foreground">
                    {`${r.uri} (${r.mimeType})`}
                  </div>
                  <p className="text-[11px] text-muted-foreground">{r.description}</p>
                </CardContent>
              </Card>
            ))}

            {sidecarFeatures.length > 0 ? (
              <Card>
                <CardContent className="space-y-1.5 pt-2.5 pb-2.5">
                  <div className="text-xs font-semibold text-foreground">Sidecar 实时后台能力</div>
                  {sidecarFeatures.map((f, idx) => (
                    <p key={idx} className="text-[11px] text-muted-foreground">
                      {`- ${f}`}
                    </p>
                  ))}
                </CardContent>
              </Card>
            ) : null}
          </TabsContent>
        </Tabs>
      </div>
    </section>
  );
}
