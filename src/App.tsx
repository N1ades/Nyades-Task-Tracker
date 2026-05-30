import { useEffect, useState, useMemo } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

interface ActivityRecord {
  timestamp: number;
  app_name: string;
  window_title: string;
  is_idle: boolean;
  mouse_clicks: number;
  key_presses: number;
}

interface TimeSegment {
  appName: string;
  windowTitle: string;
  isIdle: boolean;
  startTime: number;
  duration: number;
  mouseClicks: number;
  keyPresses: number;
}

interface GroupRule {
  id: string;
  target: "app" | "title";
  match: "contains" | "equals";
  pattern: string;
  groupName: string;
}

export default function App() {
  const [history, setHistory] = useState<ActivityRecord[]>([]);
  const [current, setCurrent] = useState<ActivityRecord | null>(null);
  const [autostart, setAutostart] = useState(false);

  // Состояние правил группировки
  const [rules, setRules] = useState<GroupRule[]>([]);
  const [newRule, setNewRule] = useState<Omit<GroupRule, "id">>({
    target: "title",
    match: "contains",
    pattern: "",
    groupName: "",
  });

  // Загрузка данных при инициализации
  useEffect(() => {
    const todayStart = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);

    invoke<ActivityRecord[]>("get_history", { startTimestamp: todayStart })
      .then(setHistory)
      .catch(console.error);

    invoke<string>("load_settings", { key: "group_rules" })
      .then((str) => setRules(JSON.parse(str)))
      .catch(console.error);

    invoke<boolean>("is_autostart_enabled")
      .then(setAutostart)
      .catch(console.error);

    const unlisten = listen<ActivityRecord>("activity-update", (event) => {
      setCurrent(event.payload);
      setHistory((prev) => [...prev, event.payload]);
    });

    return () => {
      unlisten.then((f) => f());
    };
  }, []);

  const handleAutostartToggle = async (checked: boolean) => {
    try {
      await invoke("set_autostart", { enable: checked });
      setAutostart(checked);
    } catch (e) {
      console.error(e);
    }
  };

  const saveRules = async (updatedRules: GroupRule[]) => {
    setRules(updatedRules);
    await invoke("save_settings", { key: "group_rules", value: JSON.stringify(updatedRules) });
  };

  const addRule = () => {
    if (!newRule.pattern.trim() || !newRule.groupName.trim()) return;
    const rule: GroupRule = { ...newRule, id: crypto.randomUUID() };
    saveRules([...rules, rule]);
    setNewRule({ ...newRule, pattern: "", groupName: "" });
  };

  const deleteRule = (id: string) => {
    saveRules(rules.filter((r) => r.id !== id));
  };

  // Сжатие посекундных записей в сегменты с аккумуляцией кликов и нажатий
  const timelineSegments = useMemo(() => {
    if (history.length === 0) return [];
    const segments: TimeSegment[] = [];
    let currentRec = history[0];
    let startTime = currentRec.timestamp;
    let duration = 1;
    let mouseClicks = currentRec.mouse_clicks;
    let keyPresses = currentRec.key_presses;

    for (let i = 1; i < history.length; i++) {
      const r = history[i];
      const isConsecutive = r.timestamp - (currentRec.timestamp + duration) <= 3;

      if (isConsecutive && r.app_name === currentRec.app_name && r.is_idle === currentRec.is_idle) {
        duration += r.timestamp - currentRec.timestamp;
        mouseClicks += r.mouse_clicks;
        keyPresses += r.key_presses;
        currentRec = r;
      } else {
        segments.push({
          appName: currentRec.app_name,
          windowTitle: currentRec.window_title,
          isIdle: currentRec.is_idle,
          startTime,
          duration,
          mouseClicks,
          keyPresses,
        });
        currentRec = r;
        startTime = r.timestamp;
        duration = 1;
        mouseClicks = r.mouse_clicks;
        keyPresses = r.key_presses;
      }
    }
    segments.push({
      appName: currentRec.app_name,
      windowTitle: currentRec.window_title,
      isIdle: currentRec.is_idle,
      startTime,
      duration,
      mouseClicks,
      keyPresses,
    });
    return segments;
  }, [history]);

  const getGroupNameForSegment = (seg: TimeSegment): string => {
    if (seg.isIdle) return "Неактивность (AFK)";
    for (const rule of rules) {
      const valueToMatch = rule.target === "app" ? seg.appName : seg.windowTitle;
      const cleanValue = valueToMatch.toLowerCase();
      const cleanPattern = rule.pattern.toLowerCase();
      const isMatch = rule.match === "contains" ? cleanValue.includes(cleanPattern) : cleanValue === cleanPattern;
      if (isMatch) return rule.groupName;
    }
    return "Без группы";
  };

  const recentWindows = useMemo(() => {
    return [...timelineSegments].reverse().slice(0, 25);
  }, [timelineSegments]);

  const stats = useMemo(() => {
    const groupDurations: Record<string, number> = { "Без группы": 0, "Неактивность (AFK)": 0 };
    timelineSegments.forEach((seg) => {
      const group = getGroupNameForSegment(seg);
      groupDurations[group] = (groupDurations[group] || 0) + seg.duration;
    });
    return { groupDurations };
  }, [timelineSegments, rules]);

  const getGroupColor = (name: string) => {
    if (name === "Неактивность (AFK)") return "#9ca3af";
    if (name === "Без группы") return "#cbd5e1";
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = name.charCodeAt(i) + ((hash << 5) - hash);
    }
    return "#" + ("00000" + (hash & 0x00ffffff).toString(16)).slice(-6);
  };

  const formatTime = (secs: number) => {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return `${h > 0 ? h + "ч " : ""}${m > 0 ? m + "м " : ""}${s}с`;
  };

  const formatAbsoluteTime = (ts: number) => {
    return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  const totalTrackedTime = timelineSegments.reduce((acc, s) => acc + s.duration, 0);

  return (
    <div style={{ padding: "24px", fontFamily: "Segoe UI, sans-serif", backgroundColor: "#f9fafb", minHeight: "100vh", color: "#1f2937" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "24px" }}>
        <h1 style={{ margin: 0, fontSize: "28px" }}>Умный Тайм-Трекер Pro</h1>
        
        <label style={{ display: "flex", alignItems: "center", gap: "8px", background: "#fff", padding: "8px 14px", borderRadius: "8px", boxShadow: "0 1px 2px rgba(0,0,0,0.05)", cursor: "pointer", fontSize: "14px" }}>
          <input type="checkbox" checked={autostart} onChange={(e) => handleAutostartToggle(e.target.checked)} />
          Автозапуск при старте системы
        </label>
      </div>

      {/* Монитор активности и ввода */}
      <div style={{ display: "flex", gap: "16px", marginBottom: "24px" }}>
        <div style={{ flex: 2, padding: "16px", backgroundColor: "#fff", borderRadius: "12px", boxShadow: "0 1px 3px rgba(0,0,0,0.1)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ maxWidth: "70%" }}>
            <h3 style={{ margin: "0 0 4px 0", color: "#6b7280" }}>Активное окно</h3>
            {current ? (
              <>
                <div style={{ fontSize: "18px", fontWeight: "bold" }}>{current.app_name}</div>
                <div style={{ fontSize: "14px", color: "#4b5563", textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap" }}>
                  {current.window_title}
                </div>
                <div style={{ marginTop: "8px", inlineSize: "fit-content", padding: "4px 8px", borderRadius: "6px", fontSize: "12px", fontWeight: "600", backgroundColor: current.is_idle ? "#fee2e2" : "#dcfce7", color: current.is_idle ? "#ef4444" : "#16a34a" }}>
                  {current.is_idle ? "🔴 AFK" : "🟢 Активен"}
                </div>
              </>
            ) : "Ожидание данных..."}
          </div>

          {/* Интенсивность кликов прямо сейчас */}
          <div style={{ textAlign: "right", borderLeft: "1px solid #e5e7eb", paddingLeft: "24px" }}>
            <h4 style={{ margin: "0 0 6px 0", color: "#6b7280", fontSize: "12px" }}>Действия в сек.</h4>
            <div style={{ fontSize: "15px", fontWeight: "600", color: "#374151" }}>
              🖱️ Мышь: <span style={{ color: "#2563eb" }}>{current?.mouse_clicks || 0}</span>
            </div>
            <div style={{ fontSize: "15px", fontWeight: "600", color: "#374151", marginTop: "4px" }}>
              ⌨️ Клава: <span style={{ color: "#16a34a" }}>{current?.key_presses || 0}</span>
            </div>
          </div>
        </div>

        <div style={{ flex: 1, padding: "16px", backgroundColor: "#fff", borderRadius: "12px", boxShadow: "0 1px 3px rgba(0,0,0,0.1)", display: "flex", flexDirection: "column", justifyContent: "center" }}>
          <h3 style={{ margin: "0 0 4px 0", color: "#6b7280" }}>Время за сегодня</h3>
          <div style={{ fontSize: "32px", fontWeight: "bold", color: "#2563eb" }}>{formatTime(totalTrackedTime)}</div>
        </div>
      </div>

      {/* Таймлайн */}
      <div style={{ padding: "20px", backgroundColor: "#fff", borderRadius: "12px", boxShadow: "0 1px 3px rgba(0,0,0,0.1)", marginBottom: "24px" }}>
        <h3 style={{ margin: "0 0 12px 0" }}>Хронология дня</h3>
        <div style={{ display: "flex", width: "100%", height: "40px", backgroundColor: "#f3f4f6", borderRadius: "8px", overflow: "hidden" }}>
          {timelineSegments.map((seg, idx) => {
            const pct = (seg.duration / totalTrackedTime) * 100;
            const assignedGroup = getGroupNameForSegment(seg);
            return (
              <div
                key={idx}
                style={{ width: `${pct}%`, height: "100%", backgroundColor: getGroupColor(assignedGroup), cursor: "pointer" }}
                title={`Приложение: ${seg.appName}\nОкно: ${seg.windowTitle}\nГруппа: ${assignedGroup}\nДлительность: ${formatTime(seg.duration)}\nКликов мыши: ${seg.mouseClicks}\nНажатий клавиш: ${seg.keyPresses}`}
              />
            );
          })}
        </div>
      </div>

      <div style={{ display: "flex", gap: "24px", marginBottom: "24px" }}>
        {/* Виджет Групп */}
        <div style={{ flex: 1, padding: "20px", backgroundColor: "#fff", borderRadius: "12px", boxShadow: "0 1px 3px rgba(0,0,0,0.1)" }}>
          <h3 style={{ margin: "0 0 16px 0" }}>Аналитика по группам</h3>
          {Object.entries(stats.groupDurations)
            .sort((a, b) => b[1] - a[1])
            .map(([groupName, duration]) => (
              <div key={groupName} style={{ marginBottom: "12px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "14px", marginBottom: "4px" }}>
                  <span style={{ fontWeight: "500" }}>{groupName}</span>
                  <span style={{ fontWeight: "bold" }}>{formatTime(duration)}</span>
                </div>
                <div style={{ width: "100%", height: "8px", backgroundColor: "#f3f4f6", borderRadius: "4px", overflow: "hidden" }}>
                  <div style={{ width: `${totalTrackedTime > 0 ? (duration / totalTrackedTime) * 100 : 0}%`, height: "100%", backgroundColor: getGroupColor(groupName) }} />
                </div>
              </div>
            ))}
        </div>

        {/* Конструктор правил */}
        <div style={{ flex: 1, padding: "20px", backgroundColor: "#fff", borderRadius: "12px", boxShadow: "0 1px 3px rgba(0,0,0,0.1)" }}>
          <h3 style={{ margin: "0 0 16px 0" }}>Смарт-управление группами</h3>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginBottom: "16px", padding: "12px", backgroundColor: "#f3f4f6", borderRadius: "8px" }}>
            <select value={newRule.target} onChange={(e) => setNewRule({ ...newRule, target: e.target.value as any })} style={{ padding: "6px", borderRadius: "4px" }}>
              <option value="title">Заголовок окна</option>
              <option value="app">Имя процесса (App)</option>
            </select>
            <select value={newRule.match} onChange={(e) => setNewRule({ ...newRule, match: e.target.value as any })} style={{ padding: "6px", borderRadius: "4px" }}>
              <option value="contains">Содержит</option>
              <option value="equals">Равно</option>
            </select>
            <input type="text" placeholder="Шаблон (например: GitHub)" value={newRule.pattern} onChange={(e) => setNewRule({ ...newRule, pattern: e.target.value })} style={{ padding: "6px", flex: 1, minWidth: "120px", borderRadius: "4px", border: "1px solid #d1d5db" }} />
            <input type="text" placeholder="Имя группы" value={newRule.groupName} onChange={(e) => setNewRule({ ...newRule, groupName: e.target.value })} style={{ padding: "6px", width: "120px", borderRadius: "4px", border: "1px solid #d1d5db" }} />
            <button onClick={addRule} style={{ padding: "6px 12px", backgroundColor: "#2563eb", color: "#fff", border: "none", borderRadius: "4px", cursor: "pointer", fontWeight: "bold" }}>+</button>
          </div>

          <div style={{ maxHeight: "220px", overflowY: "auto" }}>
            {rules.length === 0 ? <p style={{ fontSize: "14px", color: "#9ca3af", textAlign: "center" }}>Правила не настроены. Всё попадает в «Без группы».</p> : (
              <table style={{ width: "100%", fontSize: "13px", borderCollapse: "collapse" }}>
                <thead>
                  <tr style={{ textAlign: "left", borderBottom: "1px solid #e5e7eb", color: "#6b7280" }}>
                    <th style={{ padding: "6px" }}>Критерий</th>
                    <th style={{ padding: "6px" }}>Паттерн</th>
                    <th style={{ padding: "6px" }}>Назначить в</th>
                    <th style={{ padding: "6px" }}></th>
                  </tr>
                </thead>
                <tbody>
                  {rules.map((rule) => (
                    <tr key={rule.id} style={{ borderBottom: "1px solid #f3f4f6" }}>
                      <td style={{ padding: "6px" }}>{rule.target === "title" ? "Заголовок" : "Процесс"} ({rule.match === "contains" ? "сод." : "равен"})</td>
                      <td style={{ padding: "6px", fontWeight: "bold" }}>"{rule.pattern}"</td>
                      <td style={{ padding: "6px" }}>
                        <span style={{ display: "inline-block", padding: "2px 6px", borderRadius: "4px", backgroundColor: getGroupColor(rule.groupName), color: "#fff", fontWeight: "500" }}>{rule.groupName}</span>
                      </td>
                      <td style={{ padding: "6px", textAlign: "right" }}>
                        <button onClick={() => deleteRule(rule.id)} style={{ background: "none", border: "none", color: "#ef4444", cursor: "pointer", fontSize: "16px" }}>&times;</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* Список последних 25 окон с детальной активностью ввода */}
      <div style={{ padding: "20px", backgroundColor: "#fff", borderRadius: "12px", boxShadow: "0 1px 3px rgba(0,0,0,0.1)" }}>
        <h3 style={{ margin: "0 0 16px 0" }}>Последние 25 окон (История переключений и активность ввода)</h3>
        <div style={{ maxHeight: "450px", overflowY: "auto" }}>
          {recentWindows.length === 0 ? (
            <p style={{ fontSize: "14px", color: "#9ca3af", textAlign: "center", padding: "20px" }}>История окон пуста.</p>
          ) : (
            <table style={{ width: "100%", fontSize: "14px", borderCollapse: "collapse", textAlign: "left" }}>
              <thead>
                <tr style={{ borderBottom: "2px solid #e5e7eb", color: "#6b7280", position: "sticky", top: 0, backgroundColor: "#fff", zIndex: 10 }}>
                  <th style={{ padding: "10px" }}>Время</th>
                  <th style={{ padding: "10px" }}>Приложение</th>
                  <th style={{ padding: "10px" }}>Заголовок окна</th>
                  <th style={{ padding: "10px" }}>Удерживалось</th>
                  <th style={{ padding: "10px" }}>Суммарный ввод</th>
                  <th style={{ padding: "10px" }}>Интенсивность</th>
                  <th style={{ padding: "10px" }}>Группа</th>
                </tr>
              </thead>
              <tbody>
                {recentWindows.map((seg, idx) => {
                  const currentGroup = getGroupNameForSegment(seg);
                  const totalActions = seg.mouseClicks + seg.keyPresses;
                  const intensity = (totalActions / seg.duration).toFixed(2);

                  return (
                    <tr key={idx} style={{ borderBottom: "1px solid #f3f4f6", backgroundColor: seg.isIdle ? "#f9fafb" : "transparent" }}>
                      <td style={{ padding: "10px", color: "#6b7280" }}>{formatAbsoluteTime(seg.startTime)}</td>
                      <td style={{ padding: "10px", fontWeight: "600", color: "#111827" }}>{seg.appName}</td>
                      <td style={{ padding: "10px", color: "#4b5563", maxWidth: "300px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={seg.windowTitle}>
                        {seg.windowTitle}
                      </td>
                      <td style={{ padding: "10px", fontWeight: "500", color: "#2563eb" }}>{formatTime(seg.duration)}</td>
                      <td style={{ padding: "10px", fontSize: "13px", color: "#4b5563" }}>
                        🖱️ {seg.mouseClicks} | ⌨️ {seg.keyPresses}
                      </td>
                      <td style={{ padding: "10px", fontWeight: "600", color: totalActions > 0 ? "#16a34a" : "#9ca3af" }}>
                        {intensity}/с
                      </td>
                      <td style={{ padding: "10px" }}>
                        <span style={{ display: "inline-block", padding: "2px 8px", borderRadius: "4px", backgroundColor: getGroupColor(currentGroup), color: "#fff", fontSize: "12px", fontWeight: "500" }}>
                          {currentGroup}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}