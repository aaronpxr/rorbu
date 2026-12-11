import { memo, useMemo, type ReactNode } from 'react'
import { Linking, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { parseMarkdown, type Block, type Inline } from '../markdown/blocks'
import { radius, space, useTheme, type Palette } from './theme'

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' })

function renderInlines(list: Inline[], c: Palette, key = 'i'): ReactNode[] {
  return list.map((node, i) => {
    const k = `${key}.${i}`
    switch (node.type) {
      case 'text':
        return node.text
      case 'br':
        return '\n'
      case 'strong':
        return (
          <Text key={k} style={{ fontWeight: '700' }}>
            {renderInlines(node.children, c, k)}
          </Text>
        )
      case 'em':
        return (
          <Text key={k} style={{ fontStyle: 'italic' }}>
            {renderInlines(node.children, c, k)}
          </Text>
        )
      case 'del':
        return (
          <Text key={k} style={{ textDecorationLine: 'line-through' }}>
            {renderInlines(node.children, c, k)}
          </Text>
        )
      case 'code':
        return (
          <Text key={k} style={{ fontFamily: MONO, backgroundColor: c.codeBg }}>
            {node.text}
          </Text>
        )
      case 'link':
        return (
          <Text key={k} accessibilityRole="link" style={{ color: c.accent, textDecorationLine: 'underline' }} onPress={() => void Linking.openURL(node.href)}>
            {renderInlines(node.children, c, k)}
          </Text>
        )
    }
  })
}

function BlockView({ block, c }: { block: Block; c: Palette }) {
  switch (block.type) {
    case 'heading':
      return (
        <Text accessibilityRole="header" style={[s.text, { color: c.text, fontWeight: '700', fontSize: block.level <= 2 ? 20 : 17 }]}>
          {renderInlines(block.inlines, c)}
        </Text>
      )
    case 'paragraph':
      return <Text style={[s.text, { color: c.text }]}>{renderInlines(block.inlines, c)}</Text>
    case 'code':
      // Horizontal scroll instead of wrapping: wrapped code is wrong code.
      return (
        <ScrollView horizontal style={[s.code, { backgroundColor: c.codeBg }]} contentContainerStyle={{ padding: space.md }}>
          <Text selectable style={{ fontFamily: MONO, fontSize: 14, lineHeight: 20, color: c.text }}>
            {block.text}
          </Text>
        </ScrollView>
      )
    case 'list':
      return (
        <View style={{ gap: space.xs }}>
          {block.items.map((item, i) => (
            <View key={i} style={{ flexDirection: 'row', gap: space.sm }}>
              <Text style={[s.text, { color: c.textMuted }]}>{block.ordered ? `${block.start + i}.` : '•'}</Text>
              <View style={{ flex: 1, gap: space.xs }}>
                {item.map((b, j) => (
                  <BlockView key={j} block={b} c={c} />
                ))}
              </View>
            </View>
          ))}
        </View>
      )
    case 'quote':
      return (
        <View style={{ borderLeftWidth: 3, borderLeftColor: c.border, paddingLeft: space.md, gap: space.xs }}>
          {block.blocks.map((b, i) => (
            <BlockView key={i} block={b} c={c} />
          ))}
        </View>
      )
    case 'table':
      return (
        <ScrollView horizontal>
          <View style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: c.border }}>
            {[block.header, ...block.rows].map((row, r) => (
              <View key={r} style={{ flexDirection: 'row', backgroundColor: r === 0 ? c.surfaceAlt : undefined }}>
                {row.map((cell, i) => (
                  <Text key={i} style={[s.text, { color: c.text, minWidth: 96, padding: space.sm, fontWeight: r === 0 ? '600' : '400' }]}>
                    {renderInlines(cell, c)}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      )
    case 'hr':
      return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: c.border }} />
  }
}

/** Renders a chat answer. Text is selectable so it can be copied. */
export const Markdown = memo(function Markdown({ source }: { source: string }) {
  const { c } = useTheme()
  const blocks = useMemo(() => parseMarkdown(source), [source])
  return (
    <View style={{ gap: space.sm }}>
      {blocks.map((b, i) => (
        <BlockView key={i} block={b} c={c} />
      ))}
    </View>
  )
})

const s = StyleSheet.create({
  text: { fontSize: 16, lineHeight: 23 },
  code: { borderRadius: radius.sm }
})
