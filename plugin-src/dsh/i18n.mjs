export const t = (text,values={}) => text.replace(/\{(\w+)\}/g,(_,key)=>values[key])
