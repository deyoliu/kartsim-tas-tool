# Generates kart-core/src/physics/runtime_values.rs from KartSim's driving/initial-state.ts (numberIndex, flagIndex).
#   python kart-core/tools/gen-runtime.py   (from the repo root)
import re
src = open('external/KartSim/client/src/driving/initial-state.ts', encoding='utf-8').read()
def block(name):
    b = src[src.index(f'const {name} = {{'):]
    return re.findall(r'^\s+(\w+): (\d+),', b[:b.index('} as const;')], re.M)
snake = lambda s: re.sub(r'([A-Z])', lambda m: '_' + m.group(1).lower(), s)
out = ["// Generated from KartSim driving/initial-state.ts numberIndex and flagIndex (the runtime's 90 numbers and 34 flags).",
       '// Regenerate with the script in kart-core/tools/gen-runtime.py when KartSim changes them.', '',
       '#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]',
       '#[serde(rename_all = "camelCase")]', 'pub struct RuntimeValues {']
out += [f'    pub {snake(n)}: f64, // {i}' for n, i in block('numberIndex')]
out += [f'    pub {snake(n)}: bool, // flag {i}' for n, i in block('flagIndex')]
out.append('}')
open('kart-core/src/physics/runtime_values.rs', 'w', encoding='utf-8', newline='\n').write('\n'.join(out) + '\n')
