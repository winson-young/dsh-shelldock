export const MAX_SELECTED_INTERFACES = 32

// Linux IFNAMSIZ includes the trailing NUL. Keep names safe as plain UI labels.
let encoder
export function validInterfaceName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 15 &&
    name !== '.' && name !== '..' && /^[\p{L}\p{N}_.@+-]+$/u.test(name) &&
    !/\p{Default_Ignorable_Code_Point}/u.test(name) && (encoder ??= new TextEncoder()).encode(name).length <= 15
}
